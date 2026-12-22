import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placeholderPng } from "../agents/researcher/src/stub-researcher.ts";
import { storeFile } from "../services/media/asset-store.ts";
import { inspectMedia, mp4Duration } from "../services/media/media-inspector.ts";
import { estimateNarrationSec, SilentTtsProvider } from "../services/tts/tts-provider.ts";
import { readWavDuration } from "../services/tts/wav.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "phamca-media-"));
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("media inspection", () => {
  it("reads PNG dimensions and hashes", async () => {
    const file = path.join(dir, "a.png");
    await writeFile(file, placeholderPng(0, 90, 160));
    const info = await inspectMedia(file);
    expect(info).toMatchObject({ kind: "image", mimeType: "image/png", width: 90, height: 160 });
    expect(info.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("rejects files whose content does not match the extension", async () => {
    const file = path.join(dir, "fake.mp4");
    await writeFile(file, "definitely not a video");
    await expect(inspectMedia(file)).rejects.toThrow(/does not match/);
  });

  it("parses MP4 duration from the mvhd box", () => {
    const buf = Buffer.alloc(64);
    buf.write("mvhd", 8, "ascii");
    buf[12] = 0; // version 0
    buf.writeUInt32BE(1000, 24); // timescale at idx+16
    buf.writeUInt32BE(12_500, 28); // duration at idx+20
    expect(mp4Duration(buf)).toBe(12.5);
  });

  it("stores assets content-addressed and dedupes", async () => {
    const src = path.join(dir, "in.png");
    await writeFile(src, placeholderPng(3));
    const a = await storeFile(path.join(dir, "assets"), "scene_01", src);
    const b = await storeFile(path.join(dir, "assets"), "scene_01", src);
    expect(a.absolutePath).toBe(b.absolutePath);
    expect(b.reused).toBe(true);
  });
});

describe("placeholder TTS", () => {
  it("writes a WAV whose duration matches the narration estimate", async () => {
    const text = "một hai ba bốn năm sáu bảy tám chín mười ".repeat(13);
    const out = path.join(dir, "voice.wav");
    const res = await new SilentTtsProvider().synthesize(text, out);
    expect(res.placeholder).toBe(true);
    expect(res.durationSec).toBeCloseTo(estimateNarrationSec(text), 2);
    expect(await readWavDuration(out)).toBeCloseTo(res.durationSec, 2);
  });
});
