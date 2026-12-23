import { z } from "zod";
import { REVIEW_DECISIONS } from "../shared/constants/index.ts";
import { IsoDateTime, ProjectId, RelativePath, SchemaVersion, StageIdSchema } from "./common.schema.ts";
import { FileRecordSchema } from "./version.schema.ts";

export const ReviewDecisionSchema = z.enum(REVIEW_DECISIONS);

export const ReviewSchema = z
  .object({
    schemaVersion: SchemaVersion,
    projectId: ProjectId,
    stage: StageIdSchema,
    version: z.number().int().positive(),
    status: z.enum(["waiting_for_review", "approved", "rejected", "revision_requested"]),
    /** Project-relative paths of every file the reviewer should open. */
    outputs: z.array(RelativePath).min(1),
    /** Short human summary produced by the agent (optional). */
    summary: z.string().nullable(),
    validation: z.object({ ok: z.boolean(), warnings: z.array(z.string()) }),
    decision: ReviewDecisionSchema.nullable(),
    feedback: z.string().nullable(),
    createdAt: IsoDateTime,
    reviewedAt: IsoDateTime.nullable(),
    /**
     * Set with an APPROVE decision: the exact output bytes (path + sha256) the
     * human approved. Replaying the decision (resume) accepts only these bytes.
     * Optional: reviews written before Phase 1 / Task 2 do not have it.
     */
    approvedOutputs: z.array(FileRecordSchema).min(1).nullable().optional(),
  })
  .superRefine((r, ctx) => {
    if (r.decision !== null && r.reviewedAt === null) {
      ctx.addIssue({ code: "custom", path: ["reviewedAt"], message: "reviewedAt is required once decided" });
    }
    if (r.approvedOutputs != null && r.decision !== "approve") {
      ctx.addIssue({ code: "custom", path: ["approvedOutputs"], message: "approvedOutputs is only allowed with an approve decision" });
    }
    if ((r.decision === "reject" || r.decision === "revise") && !r.feedback?.trim()) {
      ctx.addIssue({ code: "custom", path: ["feedback"], message: "feedback is required for reject/revise" });
    }
  });

export type Review = z.infer<typeof ReviewSchema>;
export type ReviewDecisionValue = z.infer<typeof ReviewDecisionSchema>;
