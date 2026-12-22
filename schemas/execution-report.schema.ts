import { z } from "zod";
import { IsoDateTime, ProjectId, RelativePath, SchemaVersion, TokenUsageSchema } from "./common.schema.ts";

export const AUTOMATION_COMMANDS = [
  "ping",
  "open_capcut",
  "create_project",
  "import_assets",
  "execute_editing_plan",
  "save_project",
  "export_video",
  "get_status",
  "screenshot",
] as const;
export const AutomationCommandSchema = z.enum(AUTOMATION_COMMANDS);

export const ExecutionStepSchema = z.object({
  id: z.string().min(1),
  command: AutomationCommandSchema,
  status: z.enum(["ok", "failed", "skipped", "pending_integration"]),
  startedAt: IsoDateTime,
  durationMs: z.number().int().nonnegative(),
  message: z.string(),
  screenshot: RelativePath.nullable(),
  data: z.unknown().optional(),
});

export const ExecutionReportSchema = z
  .object({
    schemaVersion: SchemaVersion,
    projectId: ProjectId,
    version: z.number().int().positive(),
    editingPlanVersion: z.number().int().positive(),
    mode: z.enum(["live", "stub"]),
    /**
     * completed = CapCut project saved and MP4 exported
     * partial   = some steps succeeded, others failed or are pending integrations
     * failed    = nothing usable produced
     * simulated = stub mode, no desktop automation was performed
     */
    status: z.enum(["completed", "partial", "failed", "simulated"]),
    startedAt: IsoDateTime,
    finishedAt: IsoDateTime,
    steps: z.array(ExecutionStepSchema),
    outputs: z.object({ capcutProject: RelativePath.nullable(), video: RelativePath.nullable() }),
    pendingIntegrations: z.array(z.string()),
    tokenUsage: TokenUsageSchema,
  })
  .superRefine((r, ctx) => {
    if (r.status === "completed" && r.outputs.video === null) {
      ctx.addIssue({ code: "custom", path: ["outputs", "video"], message: "a completed report must reference the exported video" });
    }
    if (r.mode === "stub" && r.status !== "simulated") {
      ctx.addIssue({ code: "custom", path: ["status"], message: "stub runs must report status 'simulated'" });
    }
  });

export type AutomationCommand = z.infer<typeof AutomationCommandSchema>;
export type ExecutionStep = z.infer<typeof ExecutionStepSchema>;
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;
