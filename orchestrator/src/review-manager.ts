/**
 * Review files: agent-NN/review/vN.review.json, one per produced version.
 * The file lists every output the human should open. Decisions are written
 * back into the same file, so the review trail lives next to the outputs.
 * The recorded decision is the source of truth for a review: everything the
 * engine does after it (version lock, state) is derived and is replayed by
 * `resume` if a crash interrupts it.
 */
import type { ReviewDecision, StageId } from "../../shared/constants/index.ts";
import { NotFoundError, ReviewError } from "../../shared/errors/index.ts";
import { pathExists, readJsonIfExists, readJsonWithHash, writeValidatedJson } from "../../shared/utils/fs-json.ts";
import type { ProjectPaths } from "../../shared/utils/paths.ts";
import { isoNow, systemClock, type Clock } from "../../shared/utils/time.ts";
import { SCHEMA_VERSION } from "../../schemas/common.schema.ts";
import { ReviewSchema, type Review } from "../../schemas/review.schema.ts";
import type { FileRecord } from "../../schemas/version.schema.ts";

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
      approvedOutputs: null,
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

  /**
   * Validate a decision before any state changes (not yet decided, feedback
   * rules). Returns the review and a compare-and-swap token: the sha256 of
   * the exact review-file bytes that were checked. Pass it to `decide`.
   */
  async assertDecidable(
    stage: StageId,
    version: number,
    decision: ReviewDecision,
    feedback: string | null,
  ): Promise<{ review: Review; token: string }> {
    const file = this.paths.reviewFile(stage, version);
    if (!(await pathExists(file))) throw new NotFoundError(`No review file for ${stage} v${version}`);
    const { value: review, sha256: token } = await readJsonWithHash(file, ReviewSchema);
    checkDecidable(review, decision, feedback);
    return { review, token };
  }

  /**
   * Record a decision — the commit point of a review. Refuses (and writes
   * nothing) if the review file changed since `assertDecidable` produced
   * `expectedToken`. The project lock is the primary guard against concurrent
   * writers; this check catches anything that changes the file outside it.
   * `approvedOutputs` is required with APPROVE and forbidden otherwise.
   */
  async decide(
    stage: StageId,
    version: number,
    decision: ReviewDecision,
    feedback: string | null,
    expectedToken: string,
    approvedOutputs: FileRecord[] | null,
  ): Promise<Review> {
    if ((decision === "approve") !== (approvedOutputs !== null && approvedOutputs.length > 0)) {
      throw new ReviewError(`approvedOutputs must be given with, and only with, an approve decision`);
    }
    const file = this.paths.reviewFile(stage, version);
    const { value: review, sha256: token } = await readJsonWithHash(file, ReviewSchema);
    if (token !== expectedToken) {
      if (review.decision !== null) throw new ReviewError(`${stage} v${version} was already reviewed (${review.decision})`);
      throw new ReviewError(`Review file ${this.paths.rel(file)} changed since it was checked; nothing was recorded. Check it and decide again.`);
    }
    checkDecidable(review, decision, feedback);
    return writeValidatedJson(file, ReviewSchema, {
      ...review,
      status: STATUS_FOR[decision],
      decision,
      feedback: feedback?.trim() || null,
      reviewedAt: isoNow(this.clock),
      approvedOutputs,
    });
  }
}

function checkDecidable(review: Review, decision: ReviewDecision, feedback: string | null): void {
  if (review.decision !== null) throw new ReviewError(`${review.stage} v${review.version} was already reviewed (${review.decision})`);
  if ((decision === "reject" || decision === "revise") && !feedback?.trim()) {
    throw new ReviewError(`A ${decision} decision requires feedback (use --feedback "...")`);
  }
}
