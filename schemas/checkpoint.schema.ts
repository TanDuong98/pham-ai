import { z } from "zod";
import { IsoDateTime, ProjectId, SchemaVersion, StageIdSchema } from "./common.schema.ts";

export const CheckpointEventSchema = z.enum([
  "project_created",
  "stage_started",
  "outputs_validated",
  "review_requested",
  "review_decided",
  "stage_failed",
  "recovered",
  "project_completed",
  "project_cancelled",
]);

export const CheckpointSchema = z.object({
  schemaVersion: SchemaVersion,
  projectId: ProjectId,
  at: IsoDateTime,
  event: CheckpointEventSchema,
  stage: StageIdSchema.nullable(),
  version: z.number().int().nonnegative().nullable(),
  stateRevision: z.number().int().nonnegative(),
  details: z.record(z.string(), z.unknown()).optional(),
});

export type Checkpoint = z.infer<typeof CheckpointSchema>;
export type CheckpointEvent = z.infer<typeof CheckpointEventSchema>;
