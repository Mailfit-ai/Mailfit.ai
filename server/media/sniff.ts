// Real type and dimensions of an image, read from its first bytes (never the extension or the declared type).

export interface ImageInfo {
  mime: "image/png" | "image/jpeg" | "image/gif";
  width: number;
  height: number;
}

export function sniffImage(b: Buffer): ImageInfo | null {
  // PNG: signature, then the IHDR chunk (width and height on 4 bytes).
  if (b.length >= 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) && b.toString("latin1", 12, 16) === "IHDR")
    return { mime: "image/png", width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  // GIF: GIF87a or GIF89a, width and height on 2 bytes (little-endian).
  if (b.length >= 10 && /^GIF8[79]a$/.test(b.toString("latin1", 0, 6))) return { mime: "image/gif", width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  // JPEG: FF D8, then the segments up to the first SOFn, which carries the dimensions.
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) return null;
      const marker = b[i + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
        i += 2;
        continue;
      }
      const len = b.readUInt16BE(i + 2);
      const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isSof) return { mime: "image/jpeg", height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  return null;
}
