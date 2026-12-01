// Lossless removal of privacy-sensitive image metadata (EXIF/GPS, XMP, IPTC,
// text chunks) before an image leaves the browser. "Lossless" = the pixel data
// is never re-encoded; we only drop metadata segments/chunks, so quality and
// size are preserved. Formats we can't safely rewrite are returned untouched.

export function canStripMetadata(type: string): boolean {
  return type === "image/jpeg" || type === "image/png" || type === "image/webp";
}

export async function stripImageMetadata(file: File): Promise<File> {
  try {
    if (file.type === "image/jpeg") return await stripJpeg(file);
    if (file.type === "image/png") return await stripPng(file);
    if (file.type === "image/webp") return await stripWebp(file);
  } catch {
    // Never block attaching on a strip failure — fall back to the original.
  }
  return file;
}

// JPEG: walk the marker stream and keep only what decoding needs. APP1 (Exif
// and XMP, including extended XMP), APP13 (IPTC), COM and every other APPn go;
// APP0 JFIF, APP2 ICC profiles and APP14 Adobe stay, since dropping those can
// change colours or decoding. Data after EOI (MPF secondary images, each with
// its own metadata) is cut.
async function stripJpeg(file: File): Promise<File> {
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf[0] !== 0xff || buf[1] !== 0xd8) return file;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: Uint8Array[] = [buf.subarray(0, 2)];
  let pos = 2;
  let changed = false;
  while (pos + 1 < buf.length) {
    if (buf[pos] !== 0xff) return file;
    const marker = buf[pos + 1] as number;
    if (marker === 0xff) {
      pos++;
      continue;
    }
    if (marker === 0xd9) {
      out.push(buf.subarray(pos, pos + 2));
      changed ||= pos + 2 < buf.length;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      out.push(buf.subarray(pos, pos + 2));
      pos += 2;
      continue;
    }
    if (pos + 4 > buf.length) return file;
    const end = pos + 2 + view.getUint16(pos + 2);
    if (end > buf.length) return file;
    if (keepJpegSegment(marker, buf.subarray(pos + 4, end))) out.push(buf.subarray(pos, end));
    else changed = true;
    pos = end;
    if (marker !== 0xda) continue;
    // Entropy-coded scan data runs to the next marker that isn't a stuffed
    // 0xFF00 or a restart marker.
    let i = pos;
    while (i + 1 < buf.length) {
      const next = buf[i + 1] as number;
      if (buf[i] === 0xff && next !== 0x00 && next !== 0xff && (next < 0xd0 || next > 0xd7)) break;
      i++;
    }
    if (i + 1 >= buf.length) i = buf.length;
    out.push(buf.subarray(pos, i));
    pos = i;
  }
  if (!changed) return file;
  return new File(out as BlobPart[], file.name, { type: file.type });
}

function startsWith(data: Uint8Array, ascii: string): boolean {
  if (data.length < ascii.length) return false;
  for (let i = 0; i < ascii.length; i++) if (data[i] !== ascii.charCodeAt(i)) return false;
  return true;
}

function keepJpegSegment(marker: number, data: Uint8Array): boolean {
  if (marker === 0xfe) return false;
  if (marker < 0xe0 || marker > 0xef) return true;
  if (marker === 0xe0) return startsWith(data, "JFIF\0");
  if (marker === 0xe2) return startsWith(data, "ICC_PROFILE\0");
  if (marker === 0xee) return startsWith(data, "Adobe");
  return false;
}

// PNG: walk the chunk stream and drop ancillary metadata chunks. Critical
// chunks (IHDR/PLTE/IDAT/IEND) and render-affecting ancillary chunks are kept,
// so the image renders identically. CRCs of kept chunks are untouched.
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_DROP = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME", "dSIG"]);

async function stripPng(file: File): Promise<File> {
  const buf = new Uint8Array(await file.arrayBuffer());
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) return file; // not a real PNG
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const out: Uint8Array[] = [buf.subarray(0, 8)];
  let offset = 8;
  let changed = false;
  while (offset + 8 <= buf.length) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(...buf.subarray(offset + 4, offset + 8));
    const end = offset + 12 + length; // length + 4 type + 4 crc
    if (end > buf.length) break; // truncated — bail and keep original
    if (PNG_DROP.has(type)) {
      changed = true;
    } else {
      out.push(buf.subarray(offset, end));
    }
    if (type === "IEND") break;
    offset = end;
  }
  if (!changed) return file;
  return new File(out as BlobPart[], file.name, { type: file.type });
}

// WebP: drop the EXIF and XMP chunks from the RIFF container, clear their VP8X
// flag bits and fix up the RIFF size. Image chunks are copied byte for byte.
const WEBP_DROP = new Set(["EXIF", "XMP "]);
const VP8X_EXIF = 0x08;
const VP8X_XMP = 0x04;

async function stripWebp(file: File): Promise<File> {
  const buf = new Uint8Array(await file.arrayBuffer());
  const fourcc = (at: number) => String.fromCharCode(...buf.subarray(at, at + 4));
  if (buf.length < 12 || fourcc(0) !== "RIFF" || fourcc(8) !== "WEBP") return file;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const limit = Math.min(buf.length, 8 + view.getUint32(4, true));
  const out: Uint8Array[] = [];
  let offset = 12;
  let changed = false;
  while (offset + 8 <= limit) {
    const type = fourcc(offset);
    const size = view.getUint32(offset + 4, true);
    if (offset + 8 + size > limit) return file;
    const end = Math.min(offset + 8 + size + (size & 1), limit);
    if (WEBP_DROP.has(type)) {
      changed = true;
    } else if (type === "VP8X" && size >= 1) {
      const chunk = buf.slice(offset, end);
      chunk[8] = (chunk[8] as number) & ~(VP8X_EXIF | VP8X_XMP);
      out.push(chunk);
    } else {
      out.push(buf.subarray(offset, end));
    }
    offset = end;
  }
  if (!changed) return file;
  const header = buf.slice(0, 12);
  const body = out.reduce((n, c) => n + c.length, 0);
  new DataView(header.buffer).setUint32(4, body + 4, true);
  return new File([header, ...out] as BlobPart[], file.name, { type: file.type });
}
