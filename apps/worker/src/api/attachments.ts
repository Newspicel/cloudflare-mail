import { attachment, message } from "@cfmail/db/schema";
import { ATTACHMENT_LIMITS } from "@cfmail/shared/limits";
import { Perm } from "@cfmail/shared/permissions";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { dbFromCtx } from "../db.ts";
import type { AppBindings } from "../env.ts";
import { requireUser } from "../middleware.ts";
import { requirePerm } from "../permissions.ts";

export function attachmentsRoutes() {
  const r = new Hono<AppBindings>()
    .use("*", requireUser)

    .post("/upload", async (c) => {
      const user = c.get("user")!;
      const contentType = c.req.header("content-type") ?? "application/octet-stream";
      const filename = decodeFilename(c.req.header("x-filename"));

      const body = await c.req.raw.arrayBuffer();
      if (!body.byteLength) throw new HTTPException(400, { message: "The file is empty." });
      if (body.byteLength > ATTACHMENT_LIMITS.maxFileBytes) {
        throw new HTTPException(413, {
          message: `A file can be at most ${ATTACHMENT_LIMITS.maxFileBytes / (1024 * 1024)} MB.`,
        });
      }

      const key = `draft/${user.id}/${crypto.randomUUID()}-${sanitize(filename)}`;
      await c.env.BLOBS.put(key, body, { httpMetadata: { contentType } });
      return c.json({ r2Key: key, filename, contentType, sizeBytes: body.byteLength });
    })

    // Serve a still-unsent draft blob inline, for the composer to preview an
    // embedded image across reloads. Ownership is the `draft/<userId>/` key
    // prefix (same contract as the send path). Restricted to raster images and
    // served nosniff so a draft blob can never execute as script in our origin.
    .get("/draft-blob", async (c) => {
      const user = c.get("user")!;
      const key = c.req.query("key") ?? "";
      if (!key.startsWith(`draft/${user.id}/`)) {
        throw new HTTPException(403, { message: "You don't have permission to do that." });
      }
      const obj = await c.env.BLOBS.get(key);
      if (!obj) throw new HTTPException(404, { message: "Not found." });
      const type = obj.httpMetadata?.contentType ?? "";
      if (!/^image\/(png|jpeg|gif|webp|avif)$/i.test(type)) {
        throw new HTTPException(415, { message: "Only images can be previewed." });
      }
      return new Response(obj.body, {
        headers: {
          "content-type": type,
          "x-content-type-options": "nosniff",
          "cache-control": "private, max-age=300",
          "content-security-policy": "default-src 'none'; sandbox",
        },
      });
    })

    .get("/:id", async (c) => {
      const db = dbFromCtx(c);
      const user = c.get("user")!;
      const id = c.req.param("id");

      const rows = await db
        .select({
          r2Key: attachment.r2Key,
          filename: attachment.filename,
          contentType: attachment.contentType,
          mailboxId: message.mailboxId,
        })
        .from(attachment)
        .innerJoin(message, eq(message.id, attachment.messageId))
        .where(eq(attachment.id, id))
        .limit(1);
      const row = rows[0];
      if (!row) throw new HTTPException(404, { message: "Not found." });

      await requirePerm(db, user.id, row.mailboxId, Perm.READ);
      const obj = await c.env.BLOBS.get(row.r2Key);
      if (!obj)
        throw new HTTPException(404, { message: "That attachment is no longer available." });
      return new Response(obj.body, { headers: attachmentHeaders(row.contentType, row.filename) });
    });

  return r;
}

// X-Filename is percent-encoded UTF-8 (header bytes are Latin-1); a raw name
// that doesn't decode is taken as sent.
function decodeFilename(raw: string | undefined): string {
  let name = raw ?? "";
  try {
    name = decodeURIComponent(name);
  } catch {}
  const printable = [...name].filter((ch) => ch >= " " && ch !== "\x7f").join("");
  return printable.trim() || "upload.bin";
}

function sanitize(name: string): string {
  return name.replace(/[^a-z0-9._-]+/gi, "_").slice(0, 128);
}

// Content-types that browsers may execute/render inline if sniffed. Serve them
// as opaque downloads so a malicious email-supplied attachment can't run script
// in our origin even if a client ignores content-disposition.
const RENDERABLE =
  /^(text\/html|text\/xml|application\/xhtml\+xml|image\/svg\+xml|application\/xml)/i;

export function attachmentHeaders(contentType: string, filename: string): Record<string, string> {
  const safeType =
    !contentType || RENDERABLE.test(contentType) ? "application/octet-stream" : contentType;
  return {
    "content-type": safeType,
    "content-disposition": `attachment; filename="${filename.replace(/"/g, "_")}"`,
    // Mirror the image proxy: never sniff, never let the bytes act as anything.
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
  };
}
