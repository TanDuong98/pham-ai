import { describe, expect, it } from "vitest";
import { EditingPlanSchema, type EditingPlan } from "../schemas/editing-plan.schema.ts";
import { ExecutionReportSchema } from "../schemas/execution-report.schema.ts";
import { ProjectSchema } from "../schemas/project.schema.ts";
import { ReviewSchema } from "../schemas/review.schema.ts";
import { StoryboardSchema, type Storyboard } from "../schemas/storyboard.schema.ts";

const scene = (n: number, durationSec = 30) => ({
  id: `scene_${String(n).padStart(2, "0")}`,
  order: n,
  durationSec,
  narration: "Lời dẫn.",
  emotion: "calm",
  songSection: null,
  visualBrief: { description: "d", keywords: ["rain"], mood: "m", mediaPreference: "any" as const },
  onScreenText: null,
});

const storyboard = (scenes = [scene(1), scene(2)], totalDurationSec = 60): Storyboard => ({
  schemaVersion: 1,
  projectId: "phamca_001",
  title: "t",
  totalDurationSec,
  aspectRatio: "9:16",
  scenes,
});

describe("storyboard schema", () => {
  it("accepts a consistent storyboard", () => {
    expect(StoryboardSchema.safeParse(storyboard()).success).toBe(true);
  });
  it("rejects duplicate scene ids", () => {
    const r = StoryboardSchema.safeParse(storyboard([scene(1), { ...scene(2), id: "scene_01" }]));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/duplicate scene id/);
  });
  it("rejects totals that do not match the scene durations", () => {
    expect(StoryboardSchema.safeParse(storyboard(undefined, 90)).success).toBe(false);
  });
  it("rejects malformed ids and order gaps", () => {
    expect(StoryboardSchema.safeParse(storyboard([{ ...scene(1), id: "Scene-1" }, scene(2)])).success).toBe(false);
    expect(StoryboardSchema.safeParse(storyboard([scene(1), { ...scene(2), order: 3 }])).success).toBe(false);
  });
});

function plan(): EditingPlan {
  const clip = (n: number, start: number, dur: number) => ({
    id: `clip_${n}`,
    sceneId: "scene_01",
    assetId: "asset_a",
    kind: "image" as const,
    source: "agent-02/assets/scene_01/a.png",
    timelineStartSec: start,
    durationSec: dur,
    sourceInSec: 0,
    motion: "none" as const,
  });
  return {
    schemaVersion: 1,
    projectId: "phamca_001",
    inputs: { storyboardVersion: 1, assetManifestVersion: 1, voiceAudio: "audio/v.wav", backgroundMusic: null },
    canvas: { width: 1080, height: 1920, fps: 30, aspectRatio: "9:16" },
    totalDurationSec: 10,
    tracks: {
      video: [clip(1, 0, 4), clip(2, 4, 6)],
      audio: [{ id: "voice", role: "voice", source: "audio/v.wav", timelineStartSec: 0, durationSec: 10, sourceInSec: 0, volume: 1, fadeInSec: 0, fadeOutSec: 0 }],
      subtitles: [{ id: "s1", sceneId: "scene_01", startSec: 0, endSec: 3, text: "x" }],
    },
    transitions: [{ id: "t1", fromClipId: "clip_1", toClipId: "clip_2", type: "cut", durationSec: 0 }],
    notes: [],
  };
}

describe("editing plan schema", () => {
  it("accepts a contiguous timeline", () => {
    expect(EditingPlanSchema.safeParse(plan()).success).toBe(true);
  });
  it("rejects overlaps, gaps and wrong totals", () => {
    const overlap = plan();
    overlap.tracks.video[1]!.timelineStartSec = 3;
    expect(EditingPlanSchema.safeParse(overlap).success).toBe(false);
    const short = plan();
    short.totalDurationSec = 12;
    expect(EditingPlanSchema.safeParse(short).success).toBe(false);
  });
  it("rejects absolute or escaping source paths", () => {
    const abs = plan();
    abs.tracks.video[0]!.source = "/Users/x/a.png";
    expect(EditingPlanSchema.safeParse(abs).success).toBe(false);
    const esc = plan();
    esc.tracks.video[0]!.source = "../a.png";
    expect(EditingPlanSchema.safeParse(esc).success).toBe(false);
  });
  it("requires a voice track and valid transition references", () => {
    const noVoice = plan();
    noVoice.tracks.audio = [];
    expect(EditingPlanSchema.safeParse(noVoice).success).toBe(false);
    const badTr = plan();
    badTr.transitions[0]!.toClipId = "clip_9";
    expect(EditingPlanSchema.safeParse(badTr).success).toBe(false);
  });
});

describe("review / report / project schemas", () => {
  const base = {
    schemaVersion: 1,
    projectId: "phamca_001",
    stage: "agent-01",
    version: 1,
    status: "rejected",
    outputs: ["agent-01/output/v1/script.md"],
    summary: null,
    validation: { ok: true, warnings: [] },
    decision: "reject",
    feedback: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    reviewedAt: "2026-01-01T00:00:00.000Z",
  };
  it("review needs feedback for reject/revise", () => {
    expect(ReviewSchema.safeParse(base).success).toBe(false);
    expect(ReviewSchema.safeParse({ ...base, feedback: "why" }).success).toBe(true);
  });
  it("review approvedOutputs: optional (old reviews), only with approve, never empty", () => {
    const rec = { path: "agent-01/output/v1/script.md", sha256: "a".repeat(64), bytes: 10 };
    const approved = { ...base, status: "approved", decision: "approve" };
    expect(ReviewSchema.safeParse(approved).success).toBe(true); // pre-Task-2 file without the field
    expect(ReviewSchema.safeParse({ ...approved, approvedOutputs: [rec] }).success).toBe(true);
    expect(ReviewSchema.safeParse({ ...approved, approvedOutputs: [] }).success).toBe(false);
    expect(ReviewSchema.safeParse({ ...base, feedback: "why", approvedOutputs: [rec] }).success).toBe(false);
    expect(ReviewSchema.safeParse({ ...base, feedback: "why", approvedOutputs: null }).success).toBe(true);
  });
  it("a completed execution report must reference a video", () => {
    const r = {
      schemaVersion: 1, projectId: "phamca_001", version: 1, editingPlanVersion: 1, mode: "live", status: "completed",
      startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T00:00:00.000Z", steps: [],
      outputs: { capcutProject: null, video: null }, pendingIntegrations: [],
      tokenUsage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    };
    expect(ExecutionReportSchema.safeParse(r).success).toBe(false);
    expect(ExecutionReportSchema.safeParse({ ...r, outputs: { capcutProject: null, video: "final/output/v1/final.mp4" } }).success).toBe(true);
  });
  it("project applies production defaults", () => {
    const p = ProjectSchema.parse({ schemaVersion: 1, id: "phamca_001", title: "t", createdAt: "2026-01-01T00:00:00.000Z", song: { title: "a", artist: "b" } });
    expect(p.requirements).toMatchObject({ targetDuration: { minSec: 120, maxSec: 180 }, aspectRatio: "9:16", fps: 30, narrationLanguage: "vi" });
    expect(p.audio.backgroundMusicPath).toBeNull();
  });
});
