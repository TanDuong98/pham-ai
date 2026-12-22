import { z } from "zod";
import { AGENT_STATUSES, PROJECT_STATUSES, RUN_MODES, STAGE_IDS } from "../shared/constants/index.ts";
import { IsoDateTime, ProjectId, SchemaVersion, StageIdSchema, TokenUsageSchema } from "./common.schema.ts";

export const AgentStatusSchema = z.enum(AGENT_STATUSES);
export const ProjectStatusSchema = z.enum(PROJECT_STATUSES);
export const RunModeSchema = z.enum(RUN_MODES);

/** What the next run of a stage must do (set by REJECT / REVISE decisions). */
export const PendingRequestSchema = z.object({
  mode: RunModeSchema,
  feedback: z.string().nullable(),
  /** Version the feedback refers to; for REVISE this is the base to modify. */
  baseVersion: z.number().int().positive().nullable(),
});

export const StageErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
  at: IsoDateTime,
});

export const StageStateSchema = z.object({
  status: AgentStatusSchema,
  /** Latest version number allocated for this stage (0 = never run). */
  version: z.number().int().nonnegative(),
  approvedVersion: z.number().int().positive().nullable(),
  pendingRequest: PendingRequestSchema.nullable(),
  lastError: StageErrorSchema.nullable(),
  tokenUsage: TokenUsageSchema,
  updatedAt: IsoDateTime.nullable(),
});

const stagesShape = Object.fromEntries(STAGE_IDS.map((id) => [id, StageStateSchema])) as Record<
  (typeof STAGE_IDS)[number],
  typeof StageStateSchema
>;

export const WorkflowStateSchema = z.object({
  schemaVersion: SchemaVersion,
  projectId: ProjectId,
  status: ProjectStatusSchema,
  /** Stage the workflow is positioned on; null once completed. */
  currentStage: StageIdSchema.nullable(),
  /** Monotonic counter bumped on every write; used to detect lost updates. */
  revision: z.number().int().nonnegative(),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  stages: z.object(stagesShape),
  tokenUsage: TokenUsageSchema,
});

export type AgentStatusValue = z.infer<typeof AgentStatusSchema>;
export type PendingRequest = z.infer<typeof PendingRequestSchema>;
export type StageState = z.infer<typeof StageStateSchema>;
export type WorkflowState = z.infer<typeof WorkflowStateSchema>;
