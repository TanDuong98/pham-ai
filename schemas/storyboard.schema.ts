import { z } from "zod";
import {
  checkUnique,
  PositiveSeconds,
  ProjectId,
  SceneId,
  SchemaVersion,
  Seconds,
  StableId,
} from "./common.schema.ts";

export const MediaPreferenceSchema = z.enum(["video", "image", "any"]);

export const SceneSchema = z.object({
  id: SceneId,
  order: z.number().int().positive(),
  durationSec: PositiveSeconds,
  narration: z.string().min(1),
  emotion: z.string().min(1),
  /** Song section that plays under this scene, or null for narration-only scenes. */
  songSection: z
    .object({ sectionId: StableId, startSec: Seconds, endSec: Seconds })
    .refine((s) => s.endSec > s.startSec, "endSec must be > startSec")
    .nullable(),
  visualBrief: z.object({
    description: z.string().min(1),
    /** Search terms for stock media providers (English works best for Pexels/Pixabay). */
    keywords: z.array(z.string().min(1)).min(1).max(8),
    mood: z.string().min(1),
    mediaPreference: MediaPreferenceSchema,
  }),
  onScreenText: z.string().nullable(),
});

/** Allowed drift between the declared total and the sum of scene durations. */
export const DURATION_TOLERANCE_SEC = 0.5;

export const StoryboardSchema = z
  .object({
    schemaVersion: SchemaVersion,
    projectId: ProjectId,
    title: z.string().min(1),
    totalDurationSec: PositiveSeconds,
    aspectRatio: z.literal("9:16"),
    scenes: z.array(SceneSchema).min(1),
  })
  .superRefine((sb, ctx) => {
    checkUnique(sb.scenes, (s) => s.id, ctx, ["scenes"], "scene id");
    checkUnique(sb.scenes, (s) => String(s.order), ctx, ["scenes"], "scene order");
    const sorted = [...sb.scenes].map((s) => s.order).sort((a, b) => a - b);
    sorted.forEach((order, i) => {
      if (order !== i + 1) {
        ctx.addIssue({ code: "custom", path: ["scenes"], message: `scene order must be 1..${sorted.length} without gaps` });
      }
    });
    const sum = sb.scenes.reduce((acc, s) => acc + s.durationSec, 0);
    if (Math.abs(sum - sb.totalDurationSec) > DURATION_TOLERANCE_SEC) {
      ctx.addIssue({
        code: "custom",
        path: ["totalDurationSec"],
        message: `sum of scene durations (${sum.toFixed(2)}s) != totalDurationSec (${sb.totalDurationSec}s)`,
      });
    }
  });

export type Scene = z.infer<typeof SceneSchema>;
export type Storyboard = z.infer<typeof StoryboardSchema>;
