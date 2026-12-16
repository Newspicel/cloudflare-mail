import { Dialog } from "@base-ui/react/dialog";
import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ExternalLink,
  Lock,
  Maximize2,
  Minimize2,
  Paperclip,
  Send,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { rpc, unwrap } from "@/lib/api.ts";
import { cn } from "@/lib/cn.ts";
import { useUserPrefs } from "@/lib/prefs.ts";
import { contactsQuery, mailboxesQuery, meQuery, messageBodyQuery } from "@/lib/queries.ts";
import { keys } from "@/lib/query-keys.ts";
import { fillTemplate, type TemplateContext } from "@/lib/templates.ts";
import { formatDateTime, resolveDateTimeFmt } from "@/lib/time.ts";
import { AddressField } from "./address-field.tsx";
import { AttachmentList } from "./compose/attachment-list.tsx";
import {
  canSend,
  forwardedFiles as carriedFiles,
  committedAddresses,
  composeTitle,
  initialFields,
  isBlank,
  outboundAttachments,
  quoteRefFor,
  recipientsOk,
  scheduleProblem,
  selfAddresses,
  sendableMailboxes,
  sendWarnings,
  threadingFor,
} from "./compose/compose-model.ts";
import {
  type ComposeState,
  closeCompose,
  composeKey,
  composeWindowUrl,
  registerComposeQueryClient,
  useComposeState,
} from "./compose/compose-store.ts";
import {
  type BodyFormat,
  collectRecipients,
  type RecipientsValue,
  resolveInlineImages,
} from "./compose/compose-utils.ts";
import { FollowUpPopover, TemplatesPopover } from "./compose/footer-popovers.tsx";
import { FromField } from "./compose/from-field.tsx";
import { ImageChoiceDialog } from "./compose/image-choice-dialog.tsx";
import { loadMarkdownLibs, useMarkdownLibs } from "./compose/markdown-libs.ts";
import { QuotedOriginal } from "./compose/quoted-original.tsx";
import { SchedulePopover } from "./compose/schedule-popover.tsx";
import { useAttachments } from "./compose/use-attachments.ts";
import { type DraftSnapshot, useDraftPersistence } from "./compose/use-draft-persistence.ts";
import { useFromAddress } from "./compose/use-from-address.ts";
import {
  FormatToolbar,
  htmlToText,
  type PendingCmd,
  RichEditor,
  type RichEditorHandle,
  textToHtml,
} from "./rich-editor.tsx";
import { Badge } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { ButtonGroup } from "./ui/button-group.tsx";
import { useConfirm } from "./ui/confirm.tsx";
import { Field, FieldContent, FieldGroup, FieldLabel } from "./ui/field.tsx";
import { IconButton } from "./ui/icon-button.tsx";
import { Spinner } from "./ui/spinner.tsx";
import { Textarea } from "./ui/textarea.tsx";

export type { ComposeState } from "./compose/compose-store.ts";
export { openCompose } from "./compose/compose-store.ts";

export function ComposeDock() {
  const qc = useQueryClient();
  // Let the module-level openCompose() read compose prefs from the Query cache.
  useEffect(() => {
    registerComposeQueryClient(qc);
  }, [qc]);
  const s = useComposeState();
  if (!s.open) return null;
  // Remount when the target or intent changes so the form re-initializes cleanly.
  return <ComposeForm key={composeKey(s)} state={s} />;
}

// Inline value text for a Field's control (From/Subject), aligned to the label
// baseline and growing only on wrap. Shared by the <Field> rows below.
const FIELD_INPUT =
  "w-full bg-transparent py-0.5 text-[13px] leading-5 outline-none placeholder:text-muted-foreground";

export function ComposeForm({
  state: s,
  variant = "dock",
}: {
  state: ComposeState;
  // "dock" = the in-app floating panel; "window" = a standalone pop-out window.
  variant?: "dock" | "window";
}) {
  const isWindow = variant === "window";
  const qc = useQueryClient();
  const { prefs } = useUserPrefs();
  const confirm = useConfirm();
  const { data: mailboxes } = useQuery(mailboxesQuery);
  const { data: contactsData } = useQuery(contactsQuery);
  const { data: meData } = useQuery(meQuery);
  const templates = prefs.templates ?? [];
  const contacts = contactsData?.contacts ?? [];
  const sendable = sendableMailboxes(mailboxes?.mailboxes ?? []);
  const d = s.draft;
  const rep = s.replyToMessage;
  const fwd = s.forwardMessage;
  // A forward's original attachments the user removed; a reopened draft keeps them out.
  const [omitted, setOmitted] = useState<string[]>(() => d?.quoteOmitAttachmentIds ?? []);
  // The original message to quote, as a stable {messageId, kind} ref. Works for
  // a live reply/forward and for a reopened draft that persisted its quote.
  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds the autosave snapshot, which exhaustive-deps requires
  const quoteRef = useMemo(
    () => quoteRefFor({ replyToMessage: rep, forwardMessage: fwd, draft: d }, omitted),
    [rep, fwd, d, omitted],
  );
  const [init] = useState(() =>
    initialFields(
      s,
      selfAddresses(
        (mailboxes?.mailboxes ?? []).find((m) => m.id === rep?.mailboxId)?.address,
        rep?.deliveredTo,
      ),
      prefs.composeDefaultMode,
    ),
  );

  const from = useFromAddress({
    draft: d,
    replyTo: rep,
    forward: fwd,
    sendable,
    loaded: mailboxes !== undefined,
  });
  const { mailboxId, fromAddress, currentFrom } = from;
  // PGP policy of the selected sending mailbox — drives the compose indicator.
  const pgpMode = sendable.find((m) => m.id === mailboxId)?.pgpMode ?? "off";
  const [to, setTo] = useState<RecipientsValue>(init.to);
  const [cc, setCc] = useState<RecipientsValue>(init.cc);
  const [bcc, setBcc] = useState<RecipientsValue>(init.bcc);
  const [showCc, setShowCc] = useState(init.showCc);
  const [subject, setSubject] = useState(init.subject);
  // Body editor format. Default is a plain-text email; it only becomes an HTML
  // mail once rich formatting is actually used (or markdown is rendered).
  const [mode, setMode] = useState<BodyFormat>(init.mode);
  // `text` holds the plain/markdown source; `html` holds the rich-mode body.
  const [text, setText] = useState(init.text);
  const [html, setHtml] = useState(init.html);
  const editorRef = useRef<RichEditorHandle>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);
  // A format command queued while still in plain text — applied once the editor
  // mounts after promotion to HTML.
  const [pendingCmd, setPendingCmd] = useState<PendingCmd | null>(null);

  // Attachment intake; inline images land in the HTML body, promoting a
  // plain-text draft to rich when needed.
  const attach = useAttachments({
    initial: d?.attachments ?? [],
    liveCids: () => (mode === "html" ? resolveInlineImages(html).usedCids : new Set<string>()),
    embedInlineHtml: (imgHtml) => {
      const editor = editorRef.current;
      if (mode === "html" && editor) {
        editor.insertHtml(imgHtml);
      } else if (mode === "html") {
        setHtml((h) => h + imgHtml);
      } else {
        setHtml(`${textToHtml(text)}${imgHtml}`);
        setPendingCmd(null);
        setMode("html");
      }
    },
  });
  const { attachments, uploading } = attach;

  // The original being quoted: its body for the preview, its files for a forward.
  const { data: origBodyData } = useQuery({
    ...messageBodyQuery(quoteRef?.messageId ?? ""),
    enabled: Boolean(quoteRef),
  });
  // A forward carries the original's files (attached server-side at send).
  const forwardedFiles = carriedFiles(quoteRef, origBodyData?.attachments, omitted);
  const [preview, setPreview] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [scheduleOpen, setScheduleOpen] = useState(false);
  // "Remind me if no reply" — off until the user opts in; days is the window.
  const [followUp, setFollowUp] = useState(false);
  const [followUpDays, setFollowUpDays] = useState(3);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Stable identity: `references` feeds the autosave `flush`, whose change
  // would flush on every render and bypass the debounce.
  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- see above
  const { inReplyTo, references } = useMemo(
    () => threadingFor({ draft: d, replyToMessage: rep }),
    [d, rep],
  );

  // The current form state as a draft snapshot + whether it's effectively blank.
  // eslint-disable-next-line react-doctor/react-compiler-no-manual-memoization -- stable identity feeds the debounced-autosave effect's exhaustive-deps
  const currentSnapshot = useCallback((): {
    snap: DraftSnapshot;
    isEmpty: boolean;
  } => {
    const toList = collectRecipients(to);
    const ccList = collectRecipients(cc);
    const bccList = collectRecipients(bcc);
    const body = mode === "html" ? html : text;
    const snap: DraftSnapshot = {
      mailboxId,
      fromAddress,
      to: toList,
      cc: ccList,
      bcc: bccList,
      subject,
      body,
      format: mode,
      attachments,
      quote: quoteRef,
    };
    const isEmpty = isBlank({
      to,
      cc,
      bcc,
      subject,
      bodyText: mode === "html" ? htmlToText(html) : text,
      attachments: attachments.length,
    });
    return { snap, isEmpty };
  }, [mailboxId, fromAddress, to, cc, bcc, subject, text, html, mode, attachments, quoteRef]);

  const { saveState, invalidateDrafts, deleteDraft, ensureDraftSaved, suppressCloseFlush } =
    useDraftPersistence({
      initialDraftId: d?.id ?? null,
      initialMailboxId: d?.mailboxId ?? null,
      mailboxId,
      inReplyTo,
      references,
      currentSnapshot,
    });

  const mdLibs = useMarkdownLibs();

  const previewHtml = (() => {
    if (mode !== "markdown" || !text.trim() || !mdLibs) return "";
    const rendered = mdLibs.marked.parse(text, { async: false }) as string;
    return mdLibs.DOMPurify.sanitize(rendered, { USE_PROFILES: { html: true } });
  })();

  // Resolve the editor state into the wire body: plain text → text only;
  // markdown → text source + rendered html; rich → sanitized html plus a derived
  // text alternative for non-HTML clients. Shared by immediate + scheduled send.
  const buildBody = async (): Promise<{
    text: string | undefined;
    html: string | undefined;
  }> => {
    if (mode === "html") {
      const { html: resolved } = resolveInlineImages(html);
      if (!resolved.trim()) return { html: undefined, text: undefined };
      const { DOMPurify } = await loadMarkdownLibs();
      const htmlBody = DOMPurify.sanitize(resolved, { USE_PROFILES: { html: true } });
      return { html: htmlBody, text: htmlToText(html) || undefined };
    }
    if (mode === "markdown") {
      if (!text.trim()) return { text, html: undefined };
      const { marked, DOMPurify } = await loadMarkdownLibs();
      const rendered = marked.parse(text, { async: false }) as string;
      return { text, html: DOMPurify.sanitize(rendered, { USE_PROFILES: { html: true } }) };
    }
    return { text, html: undefined };
  };

  // The full outbound payload — identical whether the send fires now or later.
  const buildSendPayload = async () => {
    const body = await buildBody();
    const ccList = collectRecipients(cc);
    const bccList = collectRecipients(bcc);
    const usedCids = mode === "html" ? resolveInlineImages(html).usedCids : new Set<string>();
    return {
      mailboxId,
      fromAddress: fromAddress ?? undefined,
      to: collectRecipients(to),
      cc: ccList.length ? ccList : undefined,
      bcc: bccList.length ? bccList : undefined,
      subject,
      text: body.text,
      html: body.html,
      inReplyTo,
      references,
      quote: quoteRef ?? undefined,
      attachments: outboundAttachments(attachments, usedCids),
      followUpDays: followUp ? followUpDays : undefined,
    };
  };

  const send = useMutation({
    mutationFn: async () => unwrap(rpc.messages.send.$post({ json: await buildSendPayload() })),
    onSuccess: async (res) => {
      if (res?.pgpWarning) toast.warning(res.pgpWarning);
      else toast.success("Message sent");
      if (mailboxId) qc.invalidateQueries({ queryKey: keys.threadsRoot(mailboxId) });
      // Keep the combined "All" view's lists/counts in sync with the send.
      qc.invalidateQueries({ queryKey: keys.threadsRoot("all") });
      await deleteDraft().catch(() => {});
      finish();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "Send failed");
    },
  });

  // Defer the send: persist the draft, then hand the server the resolved payload
  // + target time. The draft becomes the scheduled record (visible/cancelable in
  // Drafts) rather than being deleted.
  // eslint-disable-next-line react-doctor/query-mutation-missing-invalidation -- onSuccess calls invalidateDrafts() (qc.invalidateQueries) already
  const schedule = useMutation({
    mutationFn: async (sendAt: number) => {
      const id = await ensureDraftSaved();
      if (!id) throw new Error("Nothing to schedule");
      return unwrap(
        rpc.drafts[":id"].schedule.$post({
          param: { id },
          json: { sendAt, payload: await buildSendPayload() },
        }),
      );
    },
    onSuccess: (_res, sendAt) => {
      toast.success(
        `Send scheduled for ${formatDateTime(new Date(sendAt), resolveDateTimeFmt(prefs))}`,
      );
      invalidateDrafts();
      // The draft now holds the scheduled payload — suppress the close-flush so
      // unmount doesn't PATCH a stale edit over it.
      suppressCloseFlush();
      finish();
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : "Failed to schedule");
    },
  });

  // Warn when a committed recipient is on the deployment blocklist — they can't
  // reach this server, so a reply would bounce. Only committed chips are checked
  // (not the in-progress input), and the query is keyed by the address set so
  // identical sets are served from cache rather than refetched on every keystroke.
  const recipientAddrs = committedAddresses(to, cc, bcc);
  const { data: blockedData } = useQuery({
    queryKey: ["blocklist-check", recipientAddrs],
    queryFn: () => unwrap(rpc.blocklist.check.$post({ json: { addresses: recipientAddrs } })),
    enabled: recipientAddrs.length > 0,
    staleTime: 30_000,
  });
  const blockedRecipients = recipientAddrs.length ? (blockedData?.blocked ?? []) : [];

  const addressesOk = recipientsOk(to, cc, bcc);
  const ready = canSend({
    mailboxId,
    to,
    cc,
    bcc,
    uploading,
    busy: send.isPending || schedule.isPending,
  });

  // Close the dock, or close the OS window when running as a pop-out.
  function finish() {
    if (isWindow) window.close();
    else closeCompose();
  }

  function discard() {
    void deleteDraft().catch(() => {});
    finish();
  }

  // Persist the in-progress message and reopen it in a real browser window.
  // window.open must run synchronously inside the click to dodge popup blockers,
  // so the window is created first and pointed at the route once the draft id
  // is known.
  function popOut() {
    const w = window.open("about:blank", "_blank", "popup,width=720,height=860");
    if (!w) {
      toast.error("Allow pop-ups to open the message in a new window");
      return;
    }
    void (async () => {
      let id: string | null;
      try {
        id = await ensureDraftSaved();
      } catch (err) {
        // Keep the message here rather than open an empty window.
        w.close();
        toast.error(err instanceof Error ? err.message : "Couldn't save the draft");
        return;
      }
      w.location.replace(id ? `/compose?draft=${encodeURIComponent(id)}` : composeWindowUrl(s));
      closeCompose();
    })();
  }

  async function passesSendGuards(): Promise<boolean> {
    const warnings = sendWarnings({
      subject,
      composed: mode === "html" ? htmlToText(html) : text,
      attached: attachments.length + forwardedFiles.length + uploading,
      blocked: blockedRecipients,
    });
    for (const w of warnings) {
      // eslint-disable-next-line no-await-in-loop -- one confirmation dialog at a time
      if (!(await confirm({ ...w, confirmLabel: "Send anyway" }))) return false;
    }
    return true;
  }

  async function attemptSend() {
    if (await passesSendGuards()) send.mutate();
  }

  // Schedule the send for `when`, applying the same pre-send guards.
  async function scheduleSend(when: Date) {
    const invalid = scheduleProblem(when, Date.now());
    if (invalid) {
      toast.error(invalid);
      return;
    }
    if (!(await passesSendGuards())) return;
    setScheduleOpen(false);
    schedule.mutate(when.getTime());
  }

  // ⌘/Ctrl+Enter sends, when enabled in preferences. Bound on the compose
  // container so it only fires while the composer is focused.
  function onContainerKeyDown(e: React.KeyboardEvent) {
    if (!prefs.sendShortcut) return;
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      if (ready) void attemptSend();
    }
  }

  // A formatting tool was used. In HTML mode run it directly; otherwise promote
  // the plain-text body to HTML and queue the command for the mounting editor.
  function runFormat(cmd: string, value?: string) {
    if (mode === "html") {
      editorRef.current?.exec(cmd, value);
      return;
    }
    setHtml(textToHtml(text));
    setPendingCmd({ cmd, value });
    setMode("html");
  }

  // Drop rich formatting back to a plain-text body.
  function exitRich() {
    setText(htmlToText(html));
    setPendingCmd(null);
    setMode("text");
  }

  function toggleMarkdown() {
    if (mode === "markdown") {
      setPreview(false);
      setMode("text");
      return;
    }
    if (mode === "html") setText(htmlToText(html));
    setPendingCmd(null);
    setMode("markdown");
  }

  // Insert a saved template at the caret. Placeholders are resolved from the
  // current recipient/sender; an unfilled subject is taken from the template.
  function insertTemplate(t: { subject?: string; body: string }) {
    const r = to.items[0];
    const ctx: TemplateContext = {
      recipientName: r?.name,
      recipientEmail: r?.address,
      myName: meData?.user?.name,
      myEmail: currentFrom,
    };
    const body = fillTemplate(t.body, ctx);
    if (t.subject && !subject.trim()) setSubject(fillTemplate(t.subject, ctx));
    if (mode === "html") {
      editorRef.current?.insertHtml(textToHtml(body));
    } else {
      const ta = bodyTextareaRef.current;
      const start = ta?.selectionStart ?? text.length;
      const end = ta?.selectionEnd ?? text.length;
      setText(text.slice(0, start) + body + text.slice(end));
      requestAnimationFrame(() => {
        const caret = start + body.length;
        ta?.focus();
        ta?.setSelectionRange(caret, caret);
      });
    }
  }

  const titleText = composeTitle(s, quoteRef);

  const content = (
    <>
      {attach.dragActive && (
        <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center bg-background/80 backdrop-blur-sm">
          <div className="flex flex-col items-center gap-2 rounded-xl border-2 border-primary border-dashed px-8 py-6 text-primary">
            <Paperclip className="size-7" />
            <span className="font-medium text-[13px]">Drop files to attach</span>
          </div>
        </div>
      )}
      <ImageChoiceDialog attach={attach} />
      <div className="flex items-center justify-between gap-2 border-b bg-muted/60 px-3 py-2 pt-[max(0.5rem,env(safe-area-inset-top))] sm:py-2">
        <div className="flex min-w-0 items-center gap-2">
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              pgpMode === "sign_encrypt"
                ? "bg-primary"
                : pgpMode === "sign"
                  ? "bg-primary/60"
                  : "bg-muted-foreground/40",
            )}
          />
          {isWindow ? (
            <span className="truncate font-semibold text-[13px] text-foreground tracking-tight">
              {titleText}
            </span>
          ) : (
            <Dialog.Title className="truncate font-semibold text-[13px] text-foreground tracking-tight">
              {titleText}
            </Dialog.Title>
          )}
        </div>
        <div className="flex items-center gap-0.5">
          {!isWindow && (
            <>
              <IconButton
                label="Open in new window"
                icon={ExternalLink}
                size="icon-sm"
                onClick={popOut}
                className="hidden sm:inline-flex"
              />
              <IconButton
                label={expanded ? "Shrink" : "Expand"}
                icon={expanded ? Minimize2 : Maximize2}
                size="icon-sm"
                onClick={() => setExpanded((v) => !v)}
                className="hidden sm:inline-flex"
              />
            </>
          )}
          {isWindow ? (
            <IconButton label="Close" icon={X} size="icon-sm" onClick={() => window.close()} />
          ) : (
            <Dialog.Close
              className="inline-flex size-7 items-center justify-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/45"
              aria-label="Close"
            >
              <X className="size-3.5" />
            </Dialog.Close>
          )}
        </div>
      </div>

      <div className="flex flex-1 flex-col overflow-y-auto px-4 py-1">
        <FieldGroup>
          <FromField from={from} />
          <AddressField
            label="To"
            value={to}
            onChange={setTo}
            placeholder="name@example.com"
            contacts={contacts}
            trailing={
              !showCc && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setShowCc(true)}
                  className="mt-px h-6 px-1.5 text-[11px]"
                >
                  Cc/Bcc
                </Button>
              )
            }
          />
          {showCc && (
            <>
              <AddressField
                label="Cc"
                value={cc}
                onChange={setCc}
                placeholder="cc@example.com"
                contacts={contacts}
              />
              <AddressField
                label="Bcc"
                value={bcc}
                onChange={setBcc}
                placeholder="bcc@example.com"
                contacts={contacts}
              />
            </>
          )}
          {blockedRecipients.length > 0 && (
            <div className="my-1.5 flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              <span>
                {blockedRecipients.length === 1
                  ? `${blockedRecipients[0]} is on your blocklist`
                  : `${blockedRecipients.join(", ")} are on your blocklist`}{" "}
                — they can't reach this server, so you won't receive any reply.
              </span>
            </div>
          )}
          <Field>
            <FieldLabel htmlFor="compose-subject">Subject</FieldLabel>
            <FieldContent>
              <input
                id="compose-subject"
                aria-label="Subject"
                value={subject}
                onChange={(e) => setSubject(e.target.value)}
                onKeyDown={(e) => {
                  // Skip the format toolbar — Tab from Subject lands in the body.
                  if (e.key !== "Tab" || e.shiftKey) return;
                  const body = mode === "html" ? editorRef.current : bodyTextareaRef.current;
                  if (!body) return;
                  e.preventDefault();
                  body.focus();
                }}
                placeholder="Subject"
                className={FIELD_INPUT}
              />
            </FieldContent>
          </Field>
        </FieldGroup>
        <FormatToolbar
          mode={mode}
          onExec={runFormat}
          onToggleMarkdown={toggleMarkdown}
          preview={preview}
          onTogglePreview={() => setPreview((v) => !v)}
          onExitRich={exitRich}
        />
        {mode === "html" ? (
          <RichEditor
            ref={editorRef}
            initialHtml={html}
            pendingCmd={pendingCmd}
            onChange={setHtml}
            placeholder="Write your message…"
          />
        ) : mode === "markdown" && preview ? (
          <div
            // biome-ignore lint/security/noDangerouslySetInnerHtml: sanitized via DOMPurify
            dangerouslySetInnerHTML={{ __html: previewHtml }} // react-doctor-disable-line dangerous-html-sink -- previewHtml is DOMPurify.sanitize() output
            className="prose prose-sm max-w-none flex-1 overflow-y-auto py-2 dark:prose-invert"
          />
        ) : (
          <Textarea
            ref={bodyTextareaRef}
            value={text}
            onChange={(e) => setText(e.target.value)}
            className={cn(
              "min-h-40 flex-1 resize-none border-0 bg-transparent px-0 py-2 shadow-none focus-visible:ring-0",
              mode === "markdown" && "font-mono",
            )}
            placeholder={
              mode === "markdown" ? "Write your message in markdown…" : "Write your message…"
            }
          />
        )}
        <AttachmentList
          attachments={attachments}
          forwarded={forwardedFiles}
          onRemove={(r2Key) =>
            attach.setAttachments((prev) => prev.filter((x) => x.r2Key !== r2Key))
          }
          onRemoveForwarded={(id) => setOmitted((prev) => [...prev, id])}
        />
        {quoteRef && (
          <QuotedOriginal
            kind={quoteRef.kind}
            html={origBodyData?.html}
            text={origBodyData?.text ?? rep?.snippet ?? fwd?.snippet ?? ""}
          />
        )}
      </div>

      <div className="flex items-center justify-between gap-3 border-t bg-muted/40 px-3 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] sm:pb-2">
        <div className="flex items-center gap-1">
          <ButtonGroup>
            <Button variant="primary" onClick={() => void attemptSend()} disabled={!ready}>
              {send.isPending ? <Spinner /> : <Send />}
              {send.isPending ? "Sending…" : "Send"}
            </Button>
            <SchedulePopover
              open={scheduleOpen}
              onOpenChange={setScheduleOpen}
              disabled={!ready}
              pending={schedule.isPending}
              onSchedule={(when) => void scheduleSend(when)}
            />
          </ButtonGroup>
          <IconButton
            label="Attach files"
            icon={Paperclip}
            onClick={() => fileInputRef.current?.click()}
            disabled={attachments.length >= ATTACHMENT_LIMITS.maxCount}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            aria-label="Attach files"
            className="hidden"
            onChange={(e) => {
              void attach.handleIncomingFiles(Array.from(e.target.files ?? []));
              e.target.value = "";
            }}
          />
          <TemplatesPopover templates={templates} onInsert={insertTemplate} />
          <FollowUpPopover
            followUp={followUp}
            onFollowUpChange={setFollowUp}
            days={followUpDays}
            onDaysChange={setFollowUpDays}
          />
        </div>
        <div className="flex min-w-0 items-center gap-2">
          {pgpMode !== "off" && (
            <Badge variant="primary" className="shrink-0">
              {pgpMode === "sign_encrypt" ? (
                <Lock className="size-3" />
              ) : (
                <ShieldCheck className="size-3" />
              )}
              {pgpMode === "sign_encrypt" ? "Encrypt + sign" : "Sign"}
            </Badge>
          )}
          <span className="flex items-center gap-1 truncate text-[11px] text-muted-foreground">
            {uploading > 0 ? (
              <>
                <Spinner className="size-3" />
                Uploading {uploading}…
              </>
            ) : !addressesOk ? (
              <span className="text-destructive">Fix the highlighted address to send</span>
            ) : sendable.length === 0 ? (
              "No sendable mailboxes"
            ) : saveState === "error" ? (
              <span className="text-destructive">Couldn't save draft</span>
            ) : saveState === "saved" ? (
              "Draft saved"
            ) : null}
          </span>
          <IconButton
            label="Discard draft"
            icon={Trash2}
            onClick={discard}
            className="hover:bg-destructive/10 hover:text-destructive"
          />
        </div>
      </div>
    </>
  );

  if (isWindow) {
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: container-level ⌘/Ctrl+Enter send shortcut; inner fields stay the focus targets
      <div // react-doctor-disable-line no-static-element-interactions -- container-level keyboard shortcut wrapper; focus stays on inner fields
        onKeyDown={onContainerKeyDown}
        onPaste={attach.onPaste}
        {...attach.dragHandlers}
        className="relative flex h-dvh flex-col overflow-hidden bg-card text-card-foreground"
      >
        {content}
      </div>
    );
  }
  return (
    <Dialog.Root
      open
      modal="trap-focus"
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) closeCompose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Popup
          onKeyDown={onContainerKeyDown}
          onPaste={attach.onPaste}
          {...attach.dragHandlers}
          className={cn(
            "fixed inset-0 z-40 flex flex-col overflow-hidden border bg-card text-card-foreground shadow-black/20 shadow-2xl outline-none transition-all duration-200 data-ending-style:translate-y-3 data-ending-style:opacity-0 data-starting-style:translate-y-3 data-starting-style:opacity-0 sm:inset-auto sm:right-6 sm:bottom-0 sm:rounded-t-xl sm:border-b-0",
            expanded
              ? "sm:h-[88vh] sm:max-h-[860px] sm:w-[760px] sm:max-w-[calc(100vw-3rem)]"
              : "sm:h-[560px] sm:w-[516px]",
          )}
        >
          {content}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
