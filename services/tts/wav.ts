/**
 * Minimal WAV (RIFF PCM) helpers: write silence, read duration. Pure Node, no
 * dependencies; used by the placeholder TTS provider and by validators.
 */
import { open } from "node:fs/promises";

const SAMPLE_RATE = 8_000;
const BITS = 8; // unsigned 8-bit PCM: silence = 0x80

export function silentWav(durationSec: number, sampleRate = SAMPLE_RATE): Buffer {
  const samples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = samples; // mono, 1 byte per sample
  const buf = Buffer.alloc(44 + dataBytes, 0x80);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // fmt chunk size
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * (BITS / 8), 28); // byte rate
  buf.writeUInt16LE(BITS / 8, 32); // block align
  buf.writeUInt16LE(BITS, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

/** Parse a RIFF/WAVE header and return its duration in seconds, or null if not a WAV. */
export function wavDurationFromHeader(header: Buffer): number | null {
  if (header.length < 12 || header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }
  let offset = 12;
  let byteRate: number | null = null;
  while (offset + 8 <= header.length) {
    const id = header.toString("ascii", offset, offset + 4);
    const size = header.readUInt32LE(offset + 4);
    if (id === "fmt " && offset + 16 <= header.length) byteRate = header.readUInt32LE(offset + 16);
    if (id === "data") return byteRate ? size / byteRate : null;
    offset += 8 + size + (size % 2);
  }
  return null;
}

export async function readWavDuration(file: string): Promise<number | null> {
  const handle = await open(file, "r");
  try {
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    return wavDurationFromHeader(buf.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
