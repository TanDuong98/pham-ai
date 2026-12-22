/**
 * Deterministic media validation: confirms a file really is the media type its
 * extension claims (magic bytes), and extracts cheap metadata (PNG/JPEG
 * dimensions, MP4/MOV duration from the `mvhd` box). No ffprobe dependency.
 */
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { ValidationError } from "../../shared/errors/index.ts";
import { sha256File } from "../../shared/utils/hash.ts";

export interface MediaInfo {
  kind: "video" | "image";
  mimeType: string;
  bytes: number;
  sha256: string;
  width: number | null;
  height: number | null;
  durationSec: number | null;
}

const EXTENSIONS: Record<string, { kind: "video" | "image"; mime: string }> = {
  ".mp4": { kind: "video", mime: "video/mp4" },
  ".m4v": { kind: "video", mime: "video/mp4" },
  ".mov": { kind: "video", mime: "video/quicktime" },
  ".webm": { kind: "video", mime: "video/webm" },
  ".jpg": { kind: "image", mime: "image/jpeg" },
  ".jpeg": { kind: "image", mime: "image/jpeg" },
  ".png": { kind: "image", mime: "image/png" },
  ".webp": { kind: "image", mime: "image/webp" },
};

export const SUPPORTED_MEDIA_EXTENSIONS = Object.keys(EXTENSIONS);

export function isSupportedMedia(file: string): boolean {
  return path.extname(file).toLowerCase() in EXTENSIONS;
}

function magicMatches(mime: string, head: Buffer): boolean {
  switch (mime) {
    case "image/png":
      return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case "image/jpeg":
      return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case "image/webp":
      return head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP";
    case "video/mp4":
    case "video/quicktime":
      return head.toString("ascii", 4, 8) === "ftyp" || ["moov", "mdat", "wide", "free"].includes(head.toString("ascii", 4, 8));
    case "video/webm":
      return head.readUInt32BE(0) === 0x1a45dfa3;
    default:
      return false;
  }
}

function pngSize(head: Buffer): { width: number; height: number } | null {
  if (head.length < 24) return null;
  return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) };
}

function jpegSize(buf: Buffer): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 9 < buf.length) {
    if (buf[offset] !== 0xff) return null;
    const marker = buf[offset + 1]!;
    const length = buf.readUInt16BE(offset + 2);
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(offset + 5), width: buf.readUInt16BE(offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/** Find the movie header box and compute duration = duration / timescale. */
export function mp4Duration(buf: Buffer): number | null {
  const idx = buf.indexOf("mvhd", 0, "ascii");
  if (idx < 4) return null;
  const version = buf[idx + 4];
  if (version === 0 && idx + 24 <= buf.length) {
    const timescale = buf.readUInt32BE(idx + 16);
    const duration = buf.readUInt32BE(idx + 20);
    return timescale > 0 ? duration / timescale : null;
  }
  if (version === 1 && idx + 36 <= buf.length) {
    const timescale = buf.readUInt32BE(idx + 24);
    const duration = Number(buf.readBigUInt64BE(idx + 28));
    return timescale > 0 ? duration / timescale : null;
  }
  return null;
}

const MAX_FULL_READ_BYTES = 512 * 1024 * 1024;

export async function inspectMedia(file: string): Promise<MediaInfo> {
  const ext = path.extname(file).toLowerCase();
  const type = EXTENSIONS[ext];
  if (!type) throw new ValidationError(`Unsupported media type: ${path.basename(file)}`, [`supported: ${SUPPORTED_MEDIA_EXTENSIONS.join(", ")}`]);
  const info = await stat(file);
  if (!info.isFile() || info.size === 0) throw new ValidationError(`Media file is empty or missing: ${file}`);

  const handle = await open(file, "r");
  let head: Buffer;
  try {
    head = Buffer.alloc(Math.min(info.size, 64 * 1024));
    await handle.read(head, 0, head.length, 0);
  } finally {
    await handle.close();
  }
  if (!magicMatches(type.mime, head)) {
    throw new ValidationError(`File content does not match ${type.mime}: ${path.basename(file)}`);
  }

  let width: number | null = null;
  let height: number | null = null;
  let durationSec: number | null = null;
  if (type.mime === "image/png") ({ width, height } = pngSize(head) ?? { width: null, height: null });
  if (type.mime === "image/jpeg") ({ width, height } = jpegSize(head) ?? { width: null, height: null });
  if ((type.mime === "video/mp4" || type.mime === "video/quicktime") && info.size <= MAX_FULL_READ_BYTES) {
    durationSec = mp4Duration(await readFile(file));
  }

  return {
    kind: type.kind,
    mimeType: type.mime,
    bytes: info.size,
    sha256: await sha256File(file),
    width,
    height,
    durationSec: durationSec !== null && durationSec > 0 ? Math.round(durationSec * 1000) / 1000 : null,
  };
}
