/**
 * The Orchestrator's workflow engine.
 *
 * Responsibilities: create projects, run the CURRENT stage only, validate its
 * outputs, version them, pause for human review, apply APPROVE / REJECT /
 * REVISE decisions, recover from interruptions. Agents never call each other;
 * only this engine decides what runs next, and it never runs the next stage
 * without an explicit approval recorded in workflow state.
 *
 * Every mutating operation holds the per-project lock, and every state change
 * is persisted atomically before the next side effect.
 */
import { copyFile, readdir } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { PROJECT_ID_PATTERN, STAGES, type ReviewDecision, type StageId } from "../../shared/constants/index.ts";
import {
  AlreadyExistsError,
  InvalidTransitionError,
  NotFoundError,
  PhamCaError,
  ValidationError,
  errorMessage,
} from "../../shared/errors/index.ts";
import type { AgentRegistry, UpstreamOutput } from "../../shared/types/agent.ts";
import { ensureDir, pathExists, readJson, writeValidatedJson } from "../../shared/utils/fs-json.ts";
import { withLock } from "../../shared/utils/lock.ts";
import { createProjectLogger } from "../../shared/utils/logger.ts";
import { ProjectPaths, projectScaffold } from "../../shared/utils/paths.ts";
import { isoNow, systemClock, type Clock } from "../../shared/utils/time.ts";
import { SCHEMA_VERSION, TokenUsageSchema, type TokenUsage } from "../../schemas/common.schema.ts";
import { ProjectSchema, type Project, type ProjectInput } from "../../schemas/project.schema.ts";
import type { Review } from "../../schemas/review.schema.ts";
import { StageInputSchema, type FileRecord, type VersionMeta } from "../../schemas/version.schema.ts";
import type { WorkflowState } from "../../schemas/workflow-state.schema.ts";
import type { Services } from "../../services/index.ts";
import { runAgent } from "./agent-runner.ts";
import { CheckpointManager } from "./checkpoint-manager.ts";
import { validateStageOutputs } from "./output-validator.ts";
import { ReviewManager } from "./review-manager.ts";
import { isRunnable, previousStageIds, StateManager, transitions } from "./state-manager.ts";
import { diffRecords, VersionManager } from "./version-manager.ts";

export interface EngineDeps {
  projectsDir: string;
  agents: AgentRegistry;
  services: Services;
  clock?: Clock;
  loggerFactory?: (projectId: string, logFile: string) => Logger;
}

export interface CreateProjectInput {
  id?: string;
  title?: string;
  song: ProjectInput["song"];
  requirements?: ProjectInput["requirements"];
  audio?: ProjectInput["audio"];
  /** Absolute paths of user files copied into the project on creation. */
  attachments?: { lyricsFile?: string; musicFile?: string };
}

export interface StageRunOutcome {
  stage: StageId;
  version: number;
  status: "waiting_for_review" | "failed";
  warnings: string[];
  errors: string[];
  reviewFile: string | null;
  tokenUsage: TokenUsage | null;
}

export interface ProjectStatusReport {
  project: Project;
  state: WorkflowState;
  /** Review awaiting a decision, if any. */
  pendingReview: Review | null;
  versions: Partial<Record<StageId, VersionMeta[]>>;
}

export interface RecoveryReport {
  actions: string[];
  state: WorkflowState;
}

interface ProjectContext {
  paths: ProjectPaths;
  state: StateManager;
  versions: VersionManager;
  reviews: ReviewManager;
  checkpoints: CheckpointManager;
  logger: Logger;
}

function usageFromError(err: unknown): TokenUsage | null {
  const details = err instanceof PhamCaError ? (err.details as { usage?: unknown } | undefined) : undefined;
  const parsed = TokenUsageSchema.safeParse(details?.usage);
  return parsed.success ? parsed.data : null;
}

export class WorkflowEngine {
  private readonly projectsDir: string;
  private readonly agents: AgentRegistry;
  private readonly services: Services;
  private readonly clock: Clock;
  private readonly loggerFactory: (projectId: string, logFile: string) => Logger;
  private readonly loggers = new Map<string, Logger>();

  constructor(deps: EngineDeps) {
    this.projectsDir = path.resolve(deps.projectsDir);
    this.agents = deps.agents;
    this.services = deps.services;
    this.clock = deps.clock ?? systemClock;
    this.loggerFactory = deps.loggerFactory ?? createProjectLogger;
  }

  // -------------------------------------------------------------------------
  // Project lifecycle
  // -------------------------------------------------------------------------

  async createProject(input: CreateProjectInput): Promise<{ project: Project; state: WorkflowState }> {
    await ensureDir(this.projectsDir);
    const id = input.id ?? (await this.nextProjectId());
    if (!PROJECT_ID_PATTERN.test(id)) throw new ValidationError(`Invalid project id "${id}"`, [String(PROJECT_ID_PATTERN)]);
    const ctx = this.context(id);
    if (await pathExists(ctx.paths.projectFile)) throw new AlreadyExistsError(`Project ${id} already exists`);

    for (const file of [input.attachments?.lyricsFile, input.attachments?.musicFile]) {
      if (file && !(await pathExists(file))) throw new NotFoundError(`Attachment not found: ${file}`);
    }
    for (const dir of projectScaffold(ctx.paths)) await ensureDir(dir);

    const song = { ...input.song };
    const audio = { backgroundMusicPath: null as string | null, ...input.audio };
    if (input.attachments?.lyricsFile) {
      const dest = path.join(ctx.paths.inputDir("agent-01"), `lyrics${path.extname(input.attachments.lyricsFile) || ".txt"}`);
      await copyFile(input.attachments.lyricsFile, dest);
      song.lyricsPath = ctx.paths.rel(dest);
    }
    if (input.attachments?.musicFile) {
      const dest = path.join(ctx.paths.audioDir, `music${path.extname(input.attachments.musicFile)}`);
      await copyFile(input.attachments.musicFile, dest);
      audio.backgroundMusicPath = ctx.paths.rel(dest);
    }
    const project = ProjectSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      id,
      title: input.title ?? `${input.song.title} – ${input.song.artist}`,
      createdAt: isoNow(this.clock),
      song,
      requirements: input.requirements,
      audio,
    });

    return withLock(ctx.paths.lock, "create", async () => {
      await writeValidatedJson(ctx.paths.projectFile, ProjectSchema, project);
      const state = await ctx.state.create();
      await ctx.checkpoints.record("project_created", { stage: null, version: null, stateRevision: state.revision });
      ctx.logger.info({ title: project.title }, "project created");
      return { project, state };
    });
  }

  async listProjects(): Promise<Array<{ id: string; title: string; status: string; currentStage: string | null }>> {
    if (!(await pathExists(this.projectsDir))) return [];
    const out = [];
    for (const entry of (await readdir(this.projectsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort()) {
      const paths = new ProjectPaths(this.projectsDir, entry);
      if (!(await pathExists(paths.projectFile)) || !(await pathExists(paths.stateFile))) continue;
      try {
        const project = await readJson(paths.projectFile, ProjectSchema);
        const state = await new StateManager(paths, this.clock).load();
        out.push({ id: project.id, title: project.title, status: state.status, currentStage: state.currentStage });
      } catch (err) {
        out.push({ id: entry, title: `(unreadable: ${errorMessage(err)})`, status: "unknown", currentStage: null });
      }
    }
    return out;
  }

  async status(projectId: string): Promise<ProjectStatusReport> {
    const ctx = await this.existingContext(projectId);
    const project = await this.loadProject(ctx);
    const state = await ctx.state.load();
    let pendingReview: Review | null = null;
    if (state.currentStage && state.stages[state.currentStage].status === "waiting_for_review") {
      pendingReview = await ctx.reviews.find(state.currentStage, state.stages[state.currentStage].version);
    }
    const versions: Partial<Record<StageId, VersionMeta[]>> = {};
    for (const stage of Object.keys(STAGES) as StageId[]) versions[stage] = await ctx.versions.list(stage);
    return { project, state, pendingReview, versions };
  }

  async cancel(projectId: string): Promise<WorkflowState> {
    const ctx = await this.existingContext(projectId);
    return withLock(ctx.paths.lock, "cancel", async () => {
      const state = await ctx.state.save(transitions.cancel(await ctx.state.load(), ctx.state.now()));
      await ctx.checkpoints.record("project_cancelled", { stage: state.currentStage, version: null, stateRevision: state.revision });
      return state;
    });
  }

  // -------------------------------------------------------------------------
  // Stage execution
  // -------------------------------------------------------------------------

  /** Run the current stage, if it is runnable. Never advances past a review gate. */
  async runCurrentStage(projectId: string): Promise<StageRunOutcome> {
    const ctx = await this.existingContext(projectId);
    return withLock(ctx.paths.lock, "run", () => this.executeStage(ctx));
  }

  private async executeStage(ctx: ProjectContext): Promise<StageRunOutcome> {
    const project = await this.loadProject(ctx);
    let state = await ctx.state.load();
    if (!isRunnable(state)) {
      const stage = state.currentStage;
      const terminal = state.status === "completed" || state.status === "cancelled";
      const why = stage && !terminal ? `${stage} is ${state.stages[stage].status}` : `project is ${state.status}`;
      throw new InvalidTransitionError(`Nothing to run: ${why}.`);
    }
    const stage = state.currentStage as StageId;
    const agent = this.agents[stage];
    const stageState = state.stages[stage];
    const request = stageState.pendingRequest;
    const mode = request?.mode ?? "initial";
    const previousVersion = request?.baseVersion ?? null;

    // Resolve and integrity-check approved upstream outputs BEFORE allocating a version.
    const upstream = await this.resolveUpstream(ctx, state, stage);
    const version = await ctx.versions.allocate(stage, stageState.version);

    await writeValidatedJson(ctx.paths.inputFile(stage, version), StageInputSchema, {
      schemaVersion: SCHEMA_VERSION,
      stage,
      version,
      mode,
      feedback: request?.feedback ?? null,
      previousVersion,
      upstream: await Promise.all(
        Object.values(upstream).map(async (u) => ({
          stage: u.stage,
          version: u.version,
          files: (await ctx.versions.getMeta(u.stage, u.version)).outputs,
        })),
      ),
      createdAt: isoNow(this.clock),
    });
    const { outputDir } = await ctx.versions.create(stage, version, { mode, previousVersion, implementation: agent.implementation });
    state = await ctx.state.save(transitions.startStage(state, stage, version, ctx.state.now()));
    await ctx.checkpoints.record("stage_started", { stage, version, stateRevision: state.revision, details: { mode } });

    let usage: TokenUsage | null = null;
    try {
      const { result } = await runAgent(agent, {
        project,
        paths: ctx.paths,
        stage,
        version,
        outputDir,
        mode,
        feedback: request?.feedback ?? null,
        previous: previousVersion ? { version: previousVersion, dir: ctx.paths.outputDir(stage, previousVersion) } : null,
        upstream,
        services: this.services,
        logger: ctx.logger.child({ stage, version }),
      });
      usage = result.tokenUsage;

      const validation = await validateStageOutputs({ paths: ctx.paths, project, stage, version, upstream });
      if (validation.errors.length > 0) throw new ValidationError(`${stage} v${version} output validation failed`, validation.errors);

      const meta = await ctx.versions.complete(stage, version, result.outputs, usage);
      await ctx.checkpoints.record("outputs_validated", { stage, version, stateRevision: state.revision });
      const reviewOutputs = [...meta.outputs.map((o) => o.path), ...(result.reviewFiles ?? [])];
      const warnings = [...(result.warnings ?? []), ...validation.warnings];
      await ctx.reviews.request(stage, version, { outputs: reviewOutputs, summary: result.summary, warnings });
      state = await ctx.state.save(transitions.completeStage(state, stage, version, usage, ctx.state.now()));
      await ctx.checkpoints.record("review_requested", { stage, version, stateRevision: state.revision });
      ctx.logger.info({ stage, version, warnings }, "waiting for review");
      return {
        stage,
        version,
        status: "waiting_for_review",
        warnings,
        errors: [],
        reviewFile: ctx.paths.rel(ctx.paths.reviewFile(stage, version)),
        tokenUsage: usage,
      };
    } catch (err) {
      usage ??= usageFromError(err);
      const code = err instanceof PhamCaError ? err.code : "INTERNAL";
      const errors = err instanceof ValidationError && err.issues.length > 0 ? err.issues : [errorMessage(err)];
      ctx.logger.error({ stage, version, code, errors }, "stage failed");
      await ctx.versions.fail(stage, version, errors.join("; "), usage);
      state = await ctx.state.save(transitions.failStage(state, stage, { code, message: errors.join("; ") }, usage, ctx.state.now()));
      await ctx.checkpoints.record("stage_failed", { stage, version, stateRevision: state.revision, details: { code } });
      if (!(err instanceof PhamCaError)) throw err; // programming error: surface it
      return { stage, version, status: "failed", warnings: [], errors, reviewFile: null, tokenUsage: usage };
    }
  }

  private async resolveUpstream(ctx: ProjectContext, state: WorkflowState, stage: StageId): Promise<Partial<Record<StageId, UpstreamOutput>>> {
    const upstream: Partial<Record<StageId, UpstreamOutput>> = {};
    for (const prev of previousStageIds(stage)) {
      const approved = state.stages[prev].approvedVersion;
      if (approved === null) throw new InvalidTransitionError(`${prev} has no approved version`);
      await ctx.versions.verifyIntegrity(prev, approved);
      upstream[prev] = { stage: prev, version: approved, dir: ctx.paths.outputDir(prev, approved) };
    }
    return upstream;
  }

  // -------------------------------------------------------------------------
  // Review
  // -------------------------------------------------------------------------

  async review(projectId: string, decision: ReviewDecision, feedback: string | null): Promise<WorkflowState> {
    const ctx = await this.existingContext(projectId);
    return withLock(ctx.paths.lock, `review:${decision}`, () => this.applyReview(ctx, decision, feedback));
  }

  /**
   * Order matters (README: "How a decision is recorded"): validate and hash → record the
   * decision in the review file (CAS; the commit point) → lock the version →
   * save state. A crash after the commit point is completed by `resume`,
   * which replays the recorded decision through `finishDecision`.
   */
  private async applyReview(ctx: ProjectContext, decision: ReviewDecision, feedback: string | null): Promise<WorkflowState> {
    const state = await ctx.state.load();
    const stage = state.currentStage;
    if (!stage || state.stages[stage].status !== "waiting_for_review") {
      throw new InvalidTransitionError(`Nothing to review: ${stage ? `${stage} is ${state.stages[stage].status}` : `project is ${state.status}`}`);
    }
    const version = state.stages[stage].version;
    // Validate everything first so a refused decision changes nothing on disk.
    transitions.applyDecision(state, stage, decision, feedback, ctx.state.now());
    const { token } = await ctx.reviews.assertDecidable(stage, version, decision, feedback);
    // The reviewer may have edited files; re-validate and fix the exact bytes being approved.
    const approvedOutputs = decision === "approve" ? await this.validatedOutputs(ctx, state, stage, version, `Cannot approve ${stage} v${version}`) : null;
    await ctx.reviews.decide(stage, version, decision, feedback, token, approvedOutputs);
    return this.finishDecision(ctx, state, stage, version, decision, feedback, approvedOutputs, "review_decided");
  }

  /**
   * Validate a version's outputs for approval and return their hashes. Refuses
   * if they fail validation or change while being validated.
   */
  private async validatedOutputs(ctx: ProjectContext, state: WorkflowState, stage: StageId, version: number, what: string): Promise<FileRecord[]> {
    const meta = await ctx.versions.getMeta(stage, version);
    const paths = meta.outputs.map((o) => o.path);
    // Hash before AND after validating, so a file changed during validation is caught.
    const hash = async (): Promise<FileRecord[]> => {
      try {
        return await ctx.versions.fileRecords(paths);
      } catch (err) {
        if (err instanceof ValidationError) throw new ValidationError(`${what}: outputs no longer validate`, err.issues);
        throw err;
      }
    };
    const before = await hash();
    const project = await this.loadProject(ctx);
    const upstream = await this.resolveUpstream(ctx, state, stage);
    const validation = await validateStageOutputs({ paths: ctx.paths, project, stage, version, upstream });
    if (validation.errors.length > 0) throw new ValidationError(`${what}: outputs no longer validate`, validation.errors);
    const changed = diffRecords(before, await hash());
    if (changed.length > 0) throw new ValidationError(`${what}: outputs changed while being validated; try again`, changed);
    return before;
  }

  /** Everything derived from a recorded decision: version lock (approve), state, checkpoints. Safe to replay. */
  private async finishDecision(
    ctx: ProjectContext,
    state: WorkflowState,
    stage: StageId,
    version: number,
    decision: ReviewDecision,
    feedback: string | null,
    approvedOutputs: FileRecord[] | null,
    event: "review_decided" | "recovered",
  ): Promise<WorkflowState> {
    if (decision === "approve") {
      if (!approvedOutputs) throw new InvalidTransitionError(`Approval of ${stage} v${version} has no approved outputs`);
      await ctx.versions.lock(stage, version, approvedOutputs);
    }
    const next = await ctx.state.save(transitions.applyDecision(state, stage, decision, feedback, ctx.state.now()));
    await ctx.checkpoints.record(event, {
      stage,
      version,
      stateRevision: next.revision,
      details: event === "recovered" ? { replayed: decision } : { decision },
    });
    if (next.status === "completed") {
      await ctx.checkpoints.record("project_completed", { stage: null, version: null, stateRevision: next.revision });
    }
    ctx.logger.info({ stage, version, decision, replayed: event === "recovered" }, "review decided");
    return next;
  }

  // -------------------------------------------------------------------------
  // Recovery
  // -------------------------------------------------------------------------

  /**
   * Repair state after a crash or kill, then (optionally) continue the current
   * stage. Never skips a review gate.
   *
   *  - stage `running` + version meta `completed`  → finish bookkeeping, request review
   *  - stage `running` otherwise                   → abandon partial version, mark failed
   *  - stage `waiting_for_review` + decided review → replay the recorded decision
   */
  async resume(projectId: string, opts: { run: boolean } = { run: true }): Promise<RecoveryReport & { run: StageRunOutcome | null }> {
    const ctx = await this.existingContext(projectId);
    return withLock(ctx.paths.lock, "resume", async () => {
      const report = await this.recover(ctx);
      let run: StageRunOutcome | null = null;
      if (opts.run && isRunnable(report.state)) {
        run = await this.executeStage(ctx);
        report.state = await ctx.state.load();
      }
      return { ...report, run };
    });
  }

  private async recover(ctx: ProjectContext): Promise<RecoveryReport> {
    const actions: string[] = [];
    let state = await ctx.state.load();
    const stage = state.currentStage;
    if (!stage || state.status === "cancelled" || state.status === "completed") return { actions, state };
    const stageState = state.stages[stage];
    const version = stageState.version;

    if (stageState.status === "running") {
      const meta = await ctx.versions.findMeta(stage, version);
      const project = await this.loadProject(ctx);
      if (meta?.status === "completed") {
        const upstream = await this.resolveUpstream(ctx, state, stage);
        const validation = await validateStageOutputs({ paths: ctx.paths, project, stage, version, upstream });
        if (validation.errors.length === 0) {
          if (!(await ctx.reviews.find(stage, version))) {
            await ctx.reviews.request(stage, version, {
              outputs: meta.outputs.map((o) => o.path),
              summary: "Recovered after interruption.",
              warnings: validation.warnings,
            });
          }
          state = await ctx.state.save(transitions.completeStage(state, stage, version, meta.tokenUsage, ctx.state.now()));
          await ctx.checkpoints.record("recovered", { stage, version, stateRevision: state.revision, details: { to: "waiting_for_review" } });
          actions.push(`${stage} v${version}: outputs were complete; moved to waiting_for_review`);
          return { actions, state };
        }
      }
      await ctx.versions.abandon(stage, version, "interrupted before completion");
      state = await ctx.state.save(
        transitions.failStage(state, stage, { code: "INTERRUPTED", message: "run was interrupted; partial output abandoned" }, null, ctx.state.now()),
      );
      await ctx.checkpoints.record("recovered", { stage, version, stateRevision: state.revision, details: { to: "failed" } });
      actions.push(`${stage} v${version}: interrupted run abandoned (kept on disk); stage will rerun as a new version`);
      return { actions, state };
    }

    if (stageState.status === "waiting_for_review") {
      const review = await ctx.reviews.find(stage, version);
      if (review?.decision) {
        // Replay the recorded decision. An approval is re-validated and accepts
        // only the bytes recorded with it (reviews from before approvedOutputs
        // existed accept the bytes that validate now).
        let approvedOutputs: FileRecord[] | null = null;
        if (review.decision === "approve") {
          const what = `Cannot replay the recorded approval of ${stage} v${version}`;
          const current = await this.validatedOutputs(ctx, state, stage, version, what);
          if (review.approvedOutputs) {
            const changed = diffRecords(review.approvedOutputs, current);
            if (changed.length > 0) throw new ValidationError(`${what}: files changed after the decision was recorded. Restore them, then run resume again.`, changed);
          }
          approvedOutputs = review.approvedOutputs ?? current;
        }
        state = await this.finishDecision(ctx, state, stage, version, review.decision, review.feedback, approvedOutputs, "recovered");
        actions.push(`${stage} v${version}: replayed recorded decision "${review.decision}"`);
      }
    }
    return { actions, state };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private context(projectId: string): ProjectContext {
    const paths = new ProjectPaths(this.projectsDir, projectId);
    let logger = this.loggers.get(projectId);
    if (!logger) {
      logger = this.loggerFactory(projectId, paths.logFile);
      this.loggers.set(projectId, logger);
    }
    return {
      paths,
      state: new StateManager(paths, this.clock),
      versions: new VersionManager(paths, this.clock),
      reviews: new ReviewManager(paths, this.clock),
      checkpoints: new CheckpointManager(paths, this.clock),
      logger,
    };
  }

  private async existingContext(projectId: string): Promise<ProjectContext> {
    if (!PROJECT_ID_PATTERN.test(projectId)) throw new ValidationError(`Invalid project id "${projectId}"`);
    const paths = new ProjectPaths(this.projectsDir, projectId);
    if (!(await pathExists(paths.projectFile))) throw new NotFoundError(`Project ${projectId} not found in ${this.projectsDir}`);
    return this.context(projectId);
  }

  private async loadProject(ctx: ProjectContext): Promise<Project> {
    return readJson(ctx.paths.projectFile, ProjectSchema);
  }

  private async nextProjectId(): Promise<string> {
    const entries = await readdir(this.projectsDir).catch(() => [] as string[]);
    const max = entries.reduce((acc, name) => {
      const n = /^phamca_(\d+)$/.exec(name)?.[1];
      return n ? Math.max(acc, Number(n)) : acc;
    }, 0);
    return `phamca_${String(max + 1).padStart(3, "0")}`;
  }
}
