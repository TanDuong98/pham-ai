import { z } from "zod";
import { IsoDateTime, RelativePath, SchemaVersion, StageIdSchema, TokenUsageSchema } from "./common.schema.ts";
import { RunModeSchema } from "./workflow-state.schema.ts";

export const FileRecordSchema = z.object({
  path: RelativePath,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  bytes: z.number().int().nonnegative(),
});

/** Record of exactly what went into a stage run (agent-NN/input/vN.json). */
export const StageInputSchema = z.object({
  schemaVersion: SchemaVersion,
  stage: StageIdSchema,
  version: z.number().int().positive(),
  mode: RunModeSchema,
  feedback: z.string().nullable(),
  /** Version used as the base (revise) or reference (regenerate). */
  previousVersion: z.number().int().positive().nullable(),
  /** Approved upstream outputs this run consumed, with hashes to detect drift. */
  upstream: z.array(
    z.object({ stage: StageIdSchema, version: z.number().int().positive(), files: z.array(FileRecordSchema) }),
  ),
  createdAt: IsoDateTime,
});

/** Metadata for one produced version (agent-NN/versions/vN.meta.json). */
export const VersionMetaSchema = z.object({
  schemaVersion: SchemaVersion,
  stage: StageIdSchema,
  version: z.number().int().positive(),
  mode: RunModeSchema,
  previousVersion: z.number().int().positive().nullable(),
  status: z.enum(["running", "completed", "failed", "abandoned"]),
  implementation: z.string(),
  startedAt: IsoDateTime,
  finishedAt: IsoDateTime.nullable(),
  outputs: z.array(FileRecordSchema),
  /** True if the reviewer edited output files by hand before approving. */
  reviewerEdited: z.boolean(),
  /** Set once approved: outputs are frozen and verified by hash before downstream use. */
  locked: z.boolean(),
  tokenUsage: TokenUsageSchema,
  error: z.string().nullable(),
});

export type FileRecord = z.infer<typeof FileRecordSchema>;
export type StageInput = z.infer<typeof StageInputSchema>;
export type VersionMeta = z.infer<typeof VersionMetaSchema>;
