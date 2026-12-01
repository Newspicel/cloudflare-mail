import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { ApiError, rpc, unwrap } from "@/lib/api.ts";
import { downscaleImage } from "@/lib/resize-image.ts";
import { canStripMetadata, stripImageMetadata } from "@/lib/strip-image-metadata.ts";
import { attachedBytes } from "./compose-model.ts";
import {
  admitFiles,
  attachmentRejection,
  CID_ATTR,
  draftBlobUrl,
  escapeAttr,
  isFileDrag,
  safeFilename,
  type UploadedAttachment,
} from "./compose-utils.ts";

function onDragOver(e: React.DragEvent) {
  if (!isFileDrag(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
}

interface Options {
  initial: UploadedAttachment[];
  // Insert inline-image HTML into the message body (promoting a plain-text
  // body to rich when needed). Called when an upload finishes, so the latest
  // one is used, never the one from the render that started it.
  embedInlineHtml: (imgHtml: string) => void;
  // Content ids of the inline images the body still shows; the rest aren't sent.
  liveCids: () => ReadonlySet<string>;
}

// A finished upload and the bytes it reserved against the total.
type Uploaded = { att: UploadedAttachment; bytes: number };

// Attachment intake for the composer: uploads (picker/drag/paste), the
// attach-vs-inline image choice with metadata stripping and downscaling, and
// the drag-overlay state.
export function useAttachments({ initial, embedInlineHtml, liveCids }: Options) {
  const [attachments, setAttachments] = useState<UploadedAttachment[]>(initial);
  const [uploading, setUploading] = useState(0);
  // Images between "Add" and the start of their upload (downscale + strip).
  const [preparing, setPreparing] = useState(0);
  const embedRef = useRef(embedInlineHtml);
  const liveCidsRef = useRef(liveCids);
  const attachmentsRef = useRef(attachments);
  // Bytes of uploads from their start until their result is in `attachments`,
  // so a batch can't overshoot the total. `listedBytes` were just added to the
  // list and are released once the render holding them commits.
  const reservedBytes = useRef(0);
  const listedBytes = useRef(0);
  useLayoutEffect(() => {
    embedRef.current = embedInlineHtml;
    liveCidsRef.current = liveCids;
    attachmentsRef.current = attachments;
    reservedBytes.current -= listedBytes.current;
    listedBytes.current = 0;
  });
  // Files being dragged over the composer (overlay) and the pending batch of
  // dropped/picked images awaiting an attach-vs-inline + strip-metadata choice.
  const [dragActive, setDragActive] = useState(false);
  const dragDepth = useRef(0);
  const [pendingImages, setPendingImages] = useState<File[]>([]);
  const [stripMeta, setStripMeta] = useState(true);
  const [placement, setPlacement] = useState<"attachment" | "inline">("inline");
  // Longest-edge cap applied to pending images before upload; 0 = keep original.
  const [resizeMax, setResizeMax] = useState(0);

  // Upload one file to draft storage and return the stored attachment (with any
  // inline/contentId flags merged in), or null on failure. Does not touch the
  // attachments list — callers surface the result through `list`, which ends
  // its reservation.
  async function uploadBlob(
    file: File,
    extra?: { inline?: boolean; contentId?: string },
  ): Promise<Uploaded | null> {
    const used = attachedBytes(
      attachmentsRef.current,
      liveCidsRef.current(),
      reservedBytes.current,
    );
    const rejection = attachmentRejection(file.size, used);
    if (rejection) {
      toast.error(`${file.name} wasn't attached: ${rejection}.`);
      return null;
    }
    const filename = safeFilename(file.name);
    reservedBytes.current += file.size;
    setUploading((n) => n + 1);
    try {
      // Raw-body upload: hc has no arg slot for opaque bodies, so the bytes ride
      // the request options; path + response stay statically typed.
      const up = await unwrap(
        rpc.attachments.upload.$post(undefined, {
          headers: {
            "content-type": file.type || "application/octet-stream",
            "x-filename": encodeURIComponent(filename),
          },
          init: { body: await file.arrayBuffer() },
        }),
      );
      return { att: { ...up, filename, ...extra }, bytes: file.size };
    } catch (err) {
      reservedBytes.current -= file.size;
      const msg =
        err instanceof ApiError
          ? typeof err.payload === "object" && err.payload && "message" in err.payload
            ? String((err.payload as { message: unknown }).message)
            : `upload failed (${err.status})`
          : err instanceof Error
            ? err.message
            : "upload failed";
      toast.error(`${file.name}: ${msg}`);
      return null;
    } finally {
      setUploading((n) => n - 1);
    }
  }

  function list(done: Uploaded[]) {
    setAttachments((prev) => [...prev, ...done.map((u) => u.att)]);
    listedBytes.current += done.reduce((sum, u) => sum + u.bytes, 0);
  }

  // Upload a plain (non-inline) attachment and append it to the list.
  async function uploadAttachment(file: File): Promise<void> {
    const up = await uploadBlob(file);
    if (up) list([up]);
  }

  // Entry point for both the file picker and drag-and-drop. Non-image files go
  // straight to attachments; images are held for the attach-vs-inline choice.
  async function handleIncomingFiles(files: File[]): Promise<void> {
    if (!files.length) return;
    const { images, others, dropped } = admitFiles(
      files,
      attachments.length + uploading + preparing + pendingImages.length,
    );
    if (dropped) toast.error(`Only ${ATTACHMENT_LIMITS.maxCount} attachments per message`);
    await Promise.all(others.map(uploadAttachment));
    if (images.length) setPendingImages((prev) => [...prev, ...images]);
  }

  // Resolve the pending images per the dialog choice: optionally downscale and
  // strip metadata, upload, then either attach or embed them inline in the
  // (rich) body. Each image counts as preparing until its upload has started,
  // so Send stays blocked for the whole pipeline.
  async function commitPendingImages(): Promise<void> {
    const images = pendingImages;
    setPendingImages([]);
    if (!images.length) return;
    const inline = placement === "inline";
    setPreparing((n) => n + images.length);
    const ups = await Promise.all(
      images.map(async (file) => {
        let upload: Promise<Uploaded | null> = Promise.resolve(null);
        try {
          // Downscale first (this re-encodes and already drops metadata), then
          // strip — a no-op on a clean re-encode but needed for un-resized images.
          const sized = resizeMax ? await downscaleImage(file, resizeMax) : file;
          const clean =
            stripMeta && canStripMetadata(sized.type) ? await stripImageMetadata(sized) : sized;
          upload = uploadBlob(
            clean,
            inline ? { inline: true, contentId: `${crypto.randomUUID()}@cfmail` } : undefined,
          );
        } finally {
          setPreparing((n) => n - 1);
        }
        return upload;
      }),
    );
    const ok = ups.filter((u): u is Uploaded => u !== null);
    if (!ok.length) return;
    list(ok);
    if (!inline) return;
    embedRef.current(
      ok
        .map(
          ({ att: up }) =>
            `<img src="${draftBlobUrl(up.r2Key)}" ${CID_ATTR}="${up.contentId}" alt="${escapeAttr(
              up.filename,
            )}" style="max-width:100%;height:auto" />`,
        )
        .join(""),
    );
  }

  // ── Drag-and-drop ──────────────────────────────────────────────────────
  function onDragEnter(e: React.DragEvent) {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current += 1;
    setDragActive(true);
  }
  function onDragLeave(e: React.DragEvent) {
    if (!isFileDrag(e)) return;
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragActive(false);
  }
  function onDrop(e: React.DragEvent) {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    dragDepth.current = 0;
    setDragActive(false);
    void handleIncomingFiles(Array.from(e.dataTransfer.files));
  }
  const dragHandlers = { onDragEnter, onDragOver, onDragLeave, onDrop };

  // Paste an image straight from the clipboard (e.g. a screenshot). Only image
  // files are intercepted — pasting text/HTML falls through to the editor.
  function onPaste(e: React.ClipboardEvent) {
    const images = Array.from(e.clipboardData.files).filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    e.preventDefault();
    void handleIncomingFiles(images);
  }

  return {
    attachments,
    setAttachments,
    uploading: uploading + preparing,
    dragActive,
    dragHandlers,
    onPaste,
    handleIncomingFiles,
    pendingImages,
    setPendingImages,
    stripMeta,
    setStripMeta,
    placement,
    setPlacement,
    resizeMax,
    setResizeMax,
    commitPendingImages,
  };
}
