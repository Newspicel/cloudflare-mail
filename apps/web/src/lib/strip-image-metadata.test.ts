import { describe, expect, it } from "vitest";
import { canStripMetadata, stripImageMetadata } from "./strip-image-metadata.ts";

const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const seg = (marker: number, payload: number[]) => {
  const len = payload.length + 2;
  return [0xff, marker, len >> 8, len & 0xff, ...payload];
};
const le32 = (n: number) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >> 24) & 0xff];
const bytes = async (f: File) => [...new Uint8Array(await f.arrayBuffer())];
const has = (hay: number[], needle: number[]) =>
  hay.some((_, i) => needle.every((b, j) => hay[i + j] === b));

describe("stripImageMetadata — JPEG", () => {
  const jfif = seg(0xe0, ascii("JFIF\0\x01\x02"));
  const icc = seg(0xe2, ascii("ICC_PROFILE\0keep"));
  const adobe = seg(0xee, ascii("Adobe-keep"));
  const dqt = seg(0xdb, [0, 1, 2, 3]);
  // Scan data with a stuffed 0xFF00 and a restart marker inside.
  const sos = [...seg(0xda, [1, 2, 3]), 0x11, 0xff, 0x00, 0x22, 0xff, 0xd0, 0x33];
  const jpeg = [
    0xff,
    0xd8,
    ...jfif,
    ...seg(0xe1, ascii("Exif\0\0GPSDATA")),
    ...seg(0xe1, ascii("http://ns.adobe.com/xap/1.0/\0<x:GPSLatitude>")),
    ...icc,
    ...seg(0xed, ascii("Photoshop 3.0\0IPTC")),
    ...seg(0xfe, ascii("a comment")),
    ...seg(0xe2, ascii("MPF\0")),
    ...adobe,
    ...dqt,
    ...sos,
    0xff,
    0xd9,
    ...ascii("SECONDARY-IMAGE-Exif"),
  ];

  it("drops Exif, XMP, IPTC, COM, MPF and trailing data, keeping what decoding needs", async () => {
    const out = await bytes(
      await stripImageMetadata(new File([new Uint8Array(jpeg)], "a.jpg", { type: "image/jpeg" })),
    );
    expect(out).toEqual([0xff, 0xd8, ...jfif, ...icc, ...adobe, ...dqt, ...sos, 0xff, 0xd9]);
    for (const leak of ["GPSDATA", "GPSLatitude", "IPTC", "comment", "SECONDARY"])
      expect(has(out, ascii(leak))).toBe(false);
  });

  it("returns a clean file untouched", async () => {
    const clean = new File(
      [new Uint8Array([0xff, 0xd8, ...jfif, ...dqt, ...sos, 0xff, 0xd9])],
      "c.jpg",
      {
        type: "image/jpeg",
      },
    );
    expect(await stripImageMetadata(clean)).toBe(clean);
  });
});

const chunk = (type: string, data: number[]) => [
  ...ascii(type),
  ...le32(data.length),
  ...data,
  ...(data.length & 1 ? [0] : []),
];
const riff = (chunks: number[]) => [
  ...ascii("RIFF"),
  ...le32(chunks.length + 4),
  ...ascii("WEBP"),
  ...chunks,
];

describe("stripImageMetadata — WebP", () => {
  it("drops EXIF/XMP chunks and clears their VP8X flags", async () => {
    const vp8x = (flags: number) => chunk("VP8X", [flags, 0, 0, 0, 9, 0, 0, 9, 0, 0]);
    const img = chunk("VP8 ", [1, 2, 3]);
    const input = riff([
      ...vp8x(0x2c),
      ...chunk("ICCP", [7, 7]),
      ...img,
      ...chunk("EXIF", ascii("GPS")),
      ...chunk("XMP ", ascii("<x/>")),
    ]);
    const out = await bytes(
      await stripImageMetadata(new File([new Uint8Array(input)], "a.webp", { type: "image/webp" })),
    );
    expect(out).toEqual(riff([...vp8x(0x20), ...chunk("ICCP", [7, 7]), ...img]));
  });

  it("is offered for WebP but not for formats it can't rewrite", () => {
    expect(canStripMetadata("image/webp")).toBe(true);
    expect(canStripMetadata("image/heic")).toBe(false);
    expect(canStripMetadata("image/gif")).toBe(false);
  });
});
