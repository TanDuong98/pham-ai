import { describe, expect, it } from "vitest";
import { buildEditingPlan, MAX_CLIPS_PER_SCENE } from "../agents/editor/src/planner.ts";
import { EditingPlanSchema } from "../schemas/editing-plan.schema.ts";
import { ProjectSchema } from "../schemas/project.schema.ts";
import type { Asset, AssetManifest } from "../schemas/asset-manifest.schema.ts";
import type { Storyboard } from "../schemas/storyboard.schema.ts";

const project = ProjectSchema.parse({ schemaVersion: 1, id: "phamca_001", title: "t", createdAt: "2026-01-01T00:00:00.000Z", song: { title: "a", artist: "b" } });

const storyboard: Storyboard = {
  schemaVersion: 1,
  projectId: "phamca_001",
  title: "t",
  totalDurationSec: 150,
  aspectRatio: "9:16",
  scenes: [40, 60, 50].map((d, i) => ({
    id: `scene_0${i + 1}`,
    order: i + 1,
    durationSec: d,
    narration: "Câu một. Câu hai dài hơn một chút! Câu ba?",
    emotion: "calm",
    songSection: null,
    visualBrief: { description: "d", keywords: ["k"], mood: "m", mediaPreference: i === 0 ? "video" : "any" },
    onScreenText: null,
  })),
};

const asset = (scene: string, n: number, kind: "video" | "image", durationSec: number | null = null): Asset => ({
  id: `asset_${scene}_${n}`,
  sceneId: scene,
  kind,
  provider: "local",
  sourceUrl: null,
  pageUrl: null,
  author: null,
  license: { name: "User-provided", url: null, attributionRequired: false, attribution: null },
  localPath: `agent-02/assets/${scene}/${n}.${kind === "video" ? "mp4" : "png"}`,
  mimeType: kind === "video" ? "video/mp4" : "image/png",
  bytes: 10,
  sha256: "a".repeat(64),
  width: 1080,
  height: 1920,
  durationSec,
  downloadedAt: "2026-01-01T00:00:00.000Z",
});

const manifest: AssetManifest = {
  schemaVersion: 1,
  projectId: "phamca_001",
  storyboardVersion: 1,
  unresolvedScenes: [],
  assets: [
    asset("scene_01", 1, "image"),
    asset("scene_01", 2, "video", 5),
    asset("scene_02", 1, "image"),
    asset("scene_02", 2, "image"),
    asset("scene_02", 3, "image"),
    asset("scene_02", 4, "image"),
    asset("scene_03", 1, "video", 60),
  ],
};

const input = (voiceSec: number | null, music = true) => ({
  project,
  storyboard,
  storyboardVersion: 1,
  manifest,
  manifestVersion: 1,
  voice: { path: "audio/voice.wav", durationSec: voiceSec },
  music: music ? { path: "audio/music.mp3" } : null,
});

describe("deterministic editing planner", () => {
  it("produces a schema-valid, contiguous plan covering every scene", () => {
    const plan = buildEditingPlan(input(null));
    expect(EditingPlanSchema.safeParse(plan).success).toBe(true);
    expect(plan.totalDurationSec).toBe(150);
    expect(new Set(plan.tracks.video.map((c) => c.sceneId))).toEqual(new Set(["scene_01", "scene_02", "scene_03"]));
    expect(plan.tracks.audio.map((a) => a.role)).toEqual(["voice", "music"]);
  });

  it("is deterministic", () => {
    expect(buildEditingPlan(input(140))).toEqual(buildEditingPlan(input(140)));
  });

  it("scales the timeline to the voice-over duration", () => {
    const plan = buildEditingPlan(input(120));
    expect(plan.totalDurationSec).toBe(120);
    expect(EditingPlanSchema.safeParse(plan).success).toBe(true);
    expect(plan.notes.join()).toMatch(/scaled/);
  });

  it("prefers the requested media kind and caps clips per scene", () => {
    const plan = buildEditingPlan(input(null));
    const s1 = plan.tracks.video.filter((c) => c.sceneId === "scene_01");
    expect(s1[0]?.kind).toBe("video");
    expect(plan.tracks.video.filter((c) => c.sceneId === "scene_02")).toHaveLength(MAX_CLIPS_PER_SCENE);
    expect(plan.notes.join()).toMatch(/freeze\/loop/); // 5s video in a longer slot
  });

  it("cuts within scenes and crossfades between scenes", () => {
    const plan = buildEditingPlan(input(null));
    const byId = new Map(plan.tracks.video.map((c) => [c.id, c]));
    for (const t of plan.transitions) {
      const same = byId.get(t.fromClipId)!.sceneId === byId.get(t.toClipId)!.sceneId;
      expect(t.type).toBe(same ? "cut" : "crossfade");
    }
  });

  it("splits narration into timed subtitles inside each scene", () => {
    const plan = buildEditingPlan(input(null));
    const s1 = plan.tracks.subtitles.filter((s) => s.sceneId === "scene_01");
    expect(s1.map((s) => s.text)).toEqual(["Câu một.", "Câu hai dài hơn một chút!", "Câu ba?"]);
    expect(s1.at(-1)?.endSec).toBe(40);
  });

  it("fails loudly when a scene has no assets", () => {
    expect(() => buildEditingPlan({ ...input(null), manifest: { ...manifest, assets: manifest.assets.filter((a) => a.sceneId !== "scene_03") } })).toThrow(/scene_03/);
  });
});
