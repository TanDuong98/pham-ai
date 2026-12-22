import { z } from "zod";
import {
  checkUnique,
  PositiveSeconds,
  ProjectId,
  RelativePath,
  SceneId,
  SchemaVersion,
  Seconds,
  StableId,
} from "./common.schema.ts";

/** Floating-point slack when comparing timeline positions. */
export const TIMELINE_EPSILON = 0.001;

export const VideoClipSchema = z.object({
  id: StableId,
  sceneId: SceneId,
  assetId: StableId,
  kind: z.enum(["video", "image"]),
  source: RelativePath,
  timelineStartSec: Seconds,
  durationSec: PositiveSeconds,
  /** Offset into the source media (0 for images). */
  sourceInSec: Seconds,
  motion: z.enum(["none", "ken_burns_in", "ken_burns_out"]),
});

export const AudioClipSchema = z.object({
  id: StableId,
  role: z.enum(["voice", "music"]),
  source: RelativePath,
  timelineStartSec: Seconds,
  durationSec: PositiveSeconds,
  sourceInSec: Seconds,
  volume: z.number().min(0).max(1),
  fadeInSec: Seconds,
  fadeOutSec: Seconds,
});

export const SubtitleSchema = z
  .object({
    id: StableId,
    sceneId: SceneId,
    startSec: Seconds,
    endSec: PositiveSeconds,
    text: z.string().min(1),
  })
  .refine((s) => s.endSec > s.startSec, { message: "endSec must be > startSec", path: ["endSec"] });

export const TransitionSchema = z.object({
  id: StableId,
  fromClipId: StableId,
  toClipId: StableId,
  type: z.enum(["cut", "crossfade", "fade_black"]),
  durationSec: Seconds,
});

export const EditingPlanSchema = z
  .object({
    schemaVersion: SchemaVersion,
    projectId: ProjectId,
    inputs: z.object({
      storyboardVersion: z.number().int().positive(),
      assetManifestVersion: z.number().int().positive(),
      voiceAudio: RelativePath,
      backgroundMusic: RelativePath.nullable(),
    }),
    canvas: z.object({
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      fps: z.number().int().positive(),
      aspectRatio: z.literal("9:16"),
    }),
    totalDurationSec: PositiveSeconds,
    tracks: z.object({
      video: z.array(VideoClipSchema).min(1),
      audio: z.array(AudioClipSchema),
      subtitles: z.array(SubtitleSchema),
    }),
    transitions: z.array(TransitionSchema),
    notes: z.array(z.string()),
  })
  .superRefine((plan, ctx) => {
    const { video, audio, subtitles } = plan.tracks;
    checkUnique(video, (c) => c.id, ctx, ["tracks", "video"], "clip id");
    checkUnique(audio, (c) => c.id, ctx, ["tracks", "audio"], "audio clip id");
    checkUnique(subtitles, (s) => s.id, ctx, ["tracks", "subtitles"], "subtitle id");
    checkUnique(plan.transitions, (t) => t.id, ctx, ["transitions"], "transition id");

    // Primary video track: sorted, no overlaps, no gaps, ends at totalDurationSec.
    const sorted = [...video].sort((a, b) => a.timelineStartSec - b.timelineStartSec);
    let cursor = 0;
    for (const clip of sorted) {
      if (Math.abs(clip.timelineStartSec - cursor) > TIMELINE_EPSILON) {
        ctx.addIssue({
          code: "custom",
          path: ["tracks", "video"],
          message: `clip ${clip.id} starts at ${clip.timelineStartSec}s; expected ${cursor.toFixed(3)}s (gap or overlap)`,
        });
      }
      cursor = clip.timelineStartSec + clip.durationSec;
    }
    if (Math.abs(cursor - plan.totalDurationSec) > TIMELINE_EPSILON) {
      ctx.addIssue({
        code: "custom",
        path: ["totalDurationSec"],
        message: `video track ends at ${cursor.toFixed(3)}s but totalDurationSec is ${plan.totalDurationSec}s`,
      });
    }

    const end = plan.totalDurationSec + TIMELINE_EPSILON;
    audio.forEach((a, i) => {
      if (a.timelineStartSec + a.durationSec > end) {
        ctx.addIssue({ code: "custom", path: ["tracks", "audio", i], message: `audio ${a.id} runs past the end of the timeline` });
      }
      if (a.fadeInSec + a.fadeOutSec > a.durationSec) {
        ctx.addIssue({ code: "custom", path: ["tracks", "audio", i], message: `audio ${a.id} fades are longer than the clip` });
      }
    });
    if (!audio.some((a) => a.role === "voice")) {
      ctx.addIssue({ code: "custom", path: ["tracks", "audio"], message: "a voice track is required" });
    }
    subtitles.forEach((s, i) => {
      if (s.endSec > end) {
        ctx.addIssue({ code: "custom", path: ["tracks", "subtitles", i], message: `subtitle ${s.id} ends after the timeline` });
      }
    });

    const clipIds = new Set(video.map((c) => c.id));
    plan.transitions.forEach((t, i) => {
      if (!clipIds.has(t.fromClipId) || !clipIds.has(t.toClipId)) {
        ctx.addIssue({ code: "custom", path: ["transitions", i], message: `transition ${t.id} references an unknown clip` });
      }
    });
  });

export type VideoClip = z.infer<typeof VideoClipSchema>;
export type AudioClip = z.infer<typeof AudioClipSchema>;
export type Subtitle = z.infer<typeof SubtitleSchema>;
export type Transition = z.infer<typeof TransitionSchema>;
export type EditingPlan = z.infer<typeof EditingPlanSchema>;
