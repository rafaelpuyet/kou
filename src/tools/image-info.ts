// Pure-byte image sniffing: format + animation, no decoder. An animated image is
// flagged so a multi-frame one is never sent to a vision model that would fail
// silently and confabulate.

type ImageFormat =
  | "png"
  | "apng"
  | "jpeg"
  | "gif"
  | "webp"
  | "bmp"
  | "svg"
  | "avif"
  | "heic"
  | "unknown";

interface ImageInfo {
  format: ImageFormat;
  mime: string;
  animated: boolean;
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_SIGS = ["GIF87a", "GIF89a"];

function latin1(buf: Buffer, start: number, end: number): string {
  return buf.toString("latin1", start, Math.min(end, buf.length));
}

/** APNG: an `acTL` chunk appears before `IDAT`/`IEND`. */
function pngAnimated(buf: Buffer): boolean {
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = latin1(buf, off + 4, off + 8);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    off += 12 + len;
  }
  return false;
}

/** WebP: animation shows as an `ANIM`/`ANMF` chunk or the VP8X flag. */
function webpAnimated(buf: Buffer): boolean {
  let off = 12;
  while (off + 8 <= buf.length) {
    const tag = latin1(buf, off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    if (tag === "ANIM" || tag === "ANMF") return true;
    if (tag === "VP8X" && ((buf[off + 8] ?? 0) & 0x02) !== 0) return true;
    off += 8 + size + (size % 2); // RIFF chunks are even-padded
  }
  return false;
}

export function sniffImage(buf: Buffer): ImageInfo {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) {
    const animated = pngAnimated(buf);
    return { format: animated ? "apng" : "png", mime: "image/png", animated };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { format: "jpeg", mime: "image/jpeg", animated: false };
  }
  if (buf.length >= 6 && GIF_SIGS.includes(latin1(buf, 0, 6))) {
    // Animated GIFs declare looping via the Netscape Application Extension.
    const animated = buf.includes(Buffer.from("NETSCAPE2.0", "latin1"));
    return { format: "gif", mime: "image/gif", animated };
  }
  if (buf.length >= 12 && latin1(buf, 0, 4) === "RIFF" && latin1(buf, 8, 12) === "WEBP") {
    return { format: "webp", mime: "image/webp", animated: webpAnimated(buf) };
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { format: "bmp", mime: "image/bmp", animated: false };
  }
  if (buf.length >= 12 && latin1(buf, 4, 8) === "ftyp") {
    const brands = latin1(buf, 8, 32);
    if (/avif|avis|av01/.test(brands)) return { format: "avif", mime: "image/avif", animated: false };
    if (/heic|heix|heim|heis|hevc|hevx|mif1|msf1/.test(brands)) return { format: "heic", mime: "image/heic", animated: false };
  }
  const head = latin1(buf, 0, 256).trimStart();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return { format: "svg", mime: "image/svg+xml", animated: false };
  }
  return { format: "unknown", mime: "", animated: false };
}

export function unsupportedForVision(info: ImageInfo): string | null {
  if (info.animated) {
    return `animated ${info.format} image: only a single still frame can be analyzed, and a multi-frame image makes the vision model fail silently and confabulate`;
  }
  if (info.format === "svg") return "SVG is not a raster image the vision model can read";
  if (info.format === "unknown") return "the bytes are not a recognizable raster image (corrupt or unsupported format)";
  return null;
}
