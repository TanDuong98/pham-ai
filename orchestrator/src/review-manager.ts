/**
 * Review files: agent-NN/review/vN.review.json, one per produced version.
 * The file lists every output the human should open. Decisions are written
 * back into the same file, so the review trail lives next to the outputs.
 */
import type { ReviewDecision, StageId } from "../../shared/constants/index.ts";
import { NotFoundError, ReviewError } from "../../shared/errors/index.ts";
import { readJsonIfExists, writeValidatedJson } from "../../shared/utils/fs-json.ts";
import type { ProjectPaths } from "../../shared/utils/paths.ts";
import { isoNow, systemClock, type Clock } from "../../shared/utils/time.ts";
import { SCHEMA_VERSION } from "../../schemas/common.schema.ts";
import { ReviewSchema, type Review } from "../../schemas/review.schema.ts";

const STATUS_FOR: Record<ReviewDecision, Review["status"]> = {
  approve: "approved",
  reject: "rejected",
  revise: "revision_requested",
};

export class ReviewManager {
  private readonly paths: ProjectPaths;
  private readonly clock: Clock;

  constructor(paths: ProjectPaths, clock: Clock = systemClock) {
    this.paths = paths;
    this.clock = clock;
  }

  async request(
    stage: StageId,
    version: number,
    opts: { outputs: string[]; summary: string | null; warnings: string[] },
  ): Promise<Review> {
    const existing = await this.find(stage, version);
    if (existing?.decision) throw new ReviewError(`Review for ${stage} v${version} is already decided (${existing.decision})`);
    return writeValidatedJson(this.paths.reviewFile(stage, version), ReviewSchema, {
      schemaVersion: SCHEMA_VERSION,
      projectId: this.paths.projectId,
      stage,
      version,
      status: "waiting_for_review",
      outputs: opts.outputs,
      summary: opts.summary,
      validation: { ok: true, warnings: opts.warnings },
      decision: null,
      feedback: null,
      createdAt: isoNow(this.clock),
      reviewedAt: null,
    });
  }

  async find(stage: StageId, version: number): Promise<Review | null> {
    return readJsonIfExists(this.paths.reviewFile(stage, version), ReviewSchema);
  }

  async get(stage: StageId, version: number): Promise<Review> {
    const review = await this.find(stage, version);
    if (!review) throw new NotFoundError(`No review file for ${stage} v${version}`);
    return review;
  }

  /** Validate a decision before any state changes (feedback rules, not yet decided). */
  async assertDecidable(stage: StageId, version: number, decision: ReviewDecision, feedback: string | null): Promise<Review> {
    const review = await this.get(stage, version);
    if (review.decision !== null) throw new ReviewError(`${stage} v${version} was already reviewed (${review.decision})`);
    if ((decision === "reject" || decision === "revise") && !feedback?.trim()) {
      throw new ReviewError(`A ${decision} decision requires feedback (use --feedback "...")`);
    }
    return review;
  }

  async decide(stage: StageId, version: number, decision: ReviewDecision, feedback: string | null): Promise<Review> {
    const review = await this.assertDecidable(stage, version, decision, feedback);
    return writeValidatedJson(this.paths.reviewFile(stage, version), ReviewSchema, {
      ...review,
      status: STATUS_FOR[decision],
      decision,
      feedback: feedback?.trim() || null,
      reviewedAt: isoNow(this.clock),
    });
  }
}
