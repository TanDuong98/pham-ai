import { z } from "zod";
import { DEFAULT_TARGET_DURATION } from "../shared/constants/index.ts";
import { IsoDateTime, PositiveSeconds, ProjectId, RelativePath, SchemaVersion } from "./common.schema.ts";

export const SongInfoSchema = z.object({
  title: z.string().min(1),
  artist: z.string().min(1),
  year: z.number().int().min(1900).max(2100).optional(),
  language: z.string().min(2).optional(),
  /** Free-form research notes supplied by the user (context, story, interviews). */
  notes: z.string().optional(),
  /** Optional project-relative file with lyrics or lyric excerpts supplied by the user. */
  lyricsPath: RelativePath.optional(),
});

export const ProductionRequirementsSchema = z
  .object({
    targetDuration: z
      .object({ minSec: PositiveSeconds, maxSec: PositiveSeconds })
      .refine((d) => d.minSec <= d.maxSec, "minSec must be <= maxSec")
      .default({ ...DEFAULT_TARGET_DURATION }),
    aspectRatio: z.literal("9:16").default("9:16"),
    resolution: z
      .object({ width: z.number().int().positive(), height: z.number().int().positive() })
      .default({ width: 1080, height: 1920 }),
    fps: z.number().int().positive().default(30),
    narrationLanguage: z.string().min(2).default("vi"),
    tone: z.string().optional(),
    extraNotes: z.string().optional(),
  })
  .default({
    targetDuration: { ...DEFAULT_TARGET_DURATION },
    aspectRatio: "9:16",
    resolution: { width: 1080, height: 1920 },
    fps: 30,
    narrationLanguage: "vi",
  });

export const ProjectSchema = z.object({
  schemaVersion: SchemaVersion,
  id: ProjectId,
  title: z.string().min(1),
  createdAt: IsoDateTime,
  song: SongInfoSchema,
  requirements: ProductionRequirementsSchema,
  audio: z
    .object({
      /** Project-relative background music file, e.g. audio/music.mp3. Supplied by the user. */
      backgroundMusicPath: RelativePath.nullable().default(null),
    })
    .default({ backgroundMusicPath: null }),
});

export type Project = z.infer<typeof ProjectSchema>;
export type ProjectInput = z.input<typeof ProjectSchema>;
export type SongInfo = z.infer<typeof SongInfoSchema>;
export type ProductionRequirements = z.infer<typeof ProductionRequirementsSchema>;
