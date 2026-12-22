/**
 * Workflow state: pure transition functions + atomic persistence.
 *
 * Transitions are pure (state in → new state out) and throw
 * InvalidTransitionError for anything not allowed, which makes the state
 * machine trivially unit-testable. `StateManager` is the only code that
 * reads/writes workflow-state.json.
 *
 * Project status meanings:
 *   created             project exists, nothing has run yet
 *   running             not blocked on the user: a stage is executing, or the
 *                       current stage is ready to run (after approve/reject/revise)
 *   waiting_for_review  current stage produced a version; user must decide
 *   failed              current stage failed; `run`/`resume` retries it
 *   completed           final stage approved
 *   cancelled           user cancelled; no further transitions
 */
import { STAGE_IDS, type ReviewDecision, type StageId } from "../../shared/constants/index.ts";
import { InvalidTransitionError, NotFoundError } from "../../shared/errors/index.ts";
import { pathExists, readJson, writeValidatedJson } from "../../shared/utils/fs-json.ts";
import type { ProjectPaths } from "../../shared/utils/paths.ts";
import { isoNow, systemClock, type Clock } from "../../shared/utils/time.ts";
import { addTokenUsage, EMPTY_TOKEN_USAGE, SCHEMA_VERSION, type TokenUsage } from "../../schemas/common.schema.ts";
import {
  WorkflowStateSchema,
  type StageState,
  type WorkflowState,
} from "../../schemas/workflow-state.schema.ts";

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

export function nextStageId(stage: StageId): StageId | null {
  const i = STAGE_IDS.indexOf(stage);
  return STAGE_IDS[i + 1] ?? null;
}

export function previousStageIds(stage: StageId): StageId[] {
  return STAGE_IDS.slice(0, STAGE_IDS.indexOf(stage));
}

function emptyStage(): StageState {
  return {
    status: "pending",
    version: 0,
    approvedVersion: null,
    pendingRequest: null,
    lastError: null,
    tokenUsage: { ...EMPTY_TOKEN_USAGE },
    updatedAt: null,
  };
}

export function initialState(projectId: string, now: string): WorkflowState {
  const stages = Object.fromEntries(STAGE_IDS.map((id) => [id, emptyStage()])) as WorkflowState["stages"];
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    status: "created",
    currentStage: STAGE_IDS[0],
    revision: 0,
    createdAt: now,
    updatedAt: now,
    stages,
    tokenUsage: { ...EMPTY_TOKEN_USAGE },
  };
}

function withStage(state: WorkflowState, stage: StageId, patch: Partial<StageState>, now: string): WorkflowState {
  return {
    ...state,
    stages: { ...state.stages, [stage]: { ...state.stages[stage], ...patch, updatedAt: now } },
  };
}

function assertActive(state: WorkflowState): void {
  if (state.status === "completed" || state.status === "cancelled") {
    throw new InvalidTransitionError(`Project ${state.projectId} is ${state.status}; no further changes are allowed`);
  }
}

function assertCurrent(state: WorkflowState, stage: StageId): void {
  if (state.currentStage !== stage) {
    throw new InvalidTransitionError(
      `Stage ${stage} is not the current stage (current: ${state.currentStage ?? "none"}). The orchestrator only runs stages in order.`,
    );
  }
}

/** Can the current stage be started right now? */
export function isRunnable(state: WorkflowState): boolean {
  if (state.status === "completed" || state.status === "cancelled" || !state.currentStage) return false;
  const s = state.stages[state.currentStage].status;
  return s === "pending" || s === "rejected" || s === "failed";
}

export const transitions = {
  /** pending | rejected | failed → running */
  startStage(state: WorkflowState, stage: StageId, version: number, now: string): WorkflowState {
    assertActive(state);
    assertCurrent(state, stage);
    const current = state.stages[stage];
    if (!["pending", "rejected", "failed"].includes(current.status)) {
      throw new InvalidTransitionError(`Cannot start ${stage}: status is ${current.status}`);
    }
    for (const prev of previousStageIds(stage)) {
      if (state.stages[prev].status !== "approved" || state.stages[prev].approvedVersion === null) {
        throw new InvalidTransitionError(`Cannot start ${stage}: upstream ${prev} is not approved`);
      }
    }
    if (version <= current.version) {
      throw new InvalidTransitionError(`Version ${version} of ${stage} must be greater than ${current.version}`);
    }
    return {
      ...withStage(state, stage, { status: "running", version, lastError: null }, now),
      status: "running",
    };
  },

  /** running → waiting_for_review */
  completeStage(state: WorkflowState, stage: StageId, version: number, usage: TokenUsage | null, now: string): WorkflowState {
    assertActive(state);
    assertCurrent(state, stage);
    const current = state.stages[stage];
    if (current.status !== "running" || current.version !== version) {
      throw new InvalidTransitionError(`Cannot complete ${stage} v${version}: status ${current.status} v${current.version}`);
    }
    const next = withStage(
      state,
      stage,
      { status: "waiting_for_review", pendingRequest: null, tokenUsage: addTokenUsage(current.tokenUsage, usage) },
      now,
    );
    return { ...next, status: "waiting_for_review", tokenUsage: addTokenUsage(state.tokenUsage, usage) };
  },

  /** running → failed (the pending request is kept so a retry uses the same mode/feedback) */
  failStage(
    state: WorkflowState,
    stage: StageId,
    error: { code: string; message: string },
    usage: TokenUsage | null,
    now: string,
  ): WorkflowState {
    assertActive(state);
    assertCurrent(state, stage);
    const current = state.stages[stage];
    if (current.status !== "running") {
      throw new InvalidTransitionError(`Cannot fail ${stage}: status is ${current.status}`);
    }
    const next = withStage(
      state,
      stage,
      { status: "failed", lastError: { ...error, at: now }, tokenUsage: addTokenUsage(current.tokenUsage, usage) },
      now,
    );
    return { ...next, status: "failed", tokenUsage: addTokenUsage(state.tokenUsage, usage) };
  },

  /** waiting_for_review → approved | rejected (with a pending request for the next run) */
  applyDecision(
    state: WorkflowState,
    stage: StageId,
    decision: ReviewDecision,
    feedback: string | null,
    now: string,
  ): WorkflowState {
    assertActive(state);
    assertCurrent(state, stage);
    const current = state.stages[stage];
    if (current.status !== "waiting_for_review") {
      throw new InvalidTransitionError(`Cannot review ${stage}: status is ${current.status}, expected waiting_for_review`);
    }
    if (decision === "approve") {
      const approved = withStage(state, stage, { status: "approved", approvedVersion: current.version, pendingRequest: null }, now);
      const next = nextStageId(stage);
      if (next === null) return { ...approved, status: "completed", currentStage: null };
      return { ...approved, status: "running", currentStage: next };
    }
    if (!feedback?.trim()) throw new InvalidTransitionError(`${decision} requires feedback`);
    return {
      ...withStage(
        state,
        stage,
        {
          status: "rejected",
          pendingRequest: {
            mode: decision === "revise" ? "revise" : "regenerate",
            feedback: feedback.trim(),
            baseVersion: current.version,
          },
        },
        now,
      ),
      status: "running",
    };
  },

  cancel(state: WorkflowState, now: string): WorkflowState {
    assertActive(state);
    return { ...state, status: "cancelled", updatedAt: now };
  },
};

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

export class StateManager {
  private readonly paths: ProjectPaths;
  private readonly clock: Clock;

  constructor(paths: ProjectPaths, clock: Clock = systemClock) {
    this.paths = paths;
    this.clock = clock;
  }

  now(): string {
    return isoNow(this.clock);
  }

  async exists(): Promise<boolean> {
    return pathExists(this.paths.stateFile);
  }

  async load(): Promise<WorkflowState> {
    if (!(await this.exists())) throw new NotFoundError(`No workflow state for project ${this.paths.projectId}`);
    return readJson(this.paths.stateFile, WorkflowStateSchema);
  }

  /**
   * Persist `next`, which must have been derived from the state at
   * `next.revision`. If the file on disk moved on meanwhile, refuse (lost
   * update). Returns the saved state with the bumped revision.
   */
  async save(next: WorkflowState): Promise<WorkflowState> {
    if (await this.exists()) {
      const onDisk = await this.load();
      if (onDisk.revision !== next.revision) {
        throw new InvalidTransitionError(
          `workflow-state.json changed concurrently (disk revision ${onDisk.revision}, expected ${next.revision})`,
        );
      }
    }
    const toWrite: WorkflowState = { ...next, revision: next.revision + 1, updatedAt: this.now() };
    return writeValidatedJson(this.paths.stateFile, WorkflowStateSchema, toWrite);
  }

  async create(): Promise<WorkflowState> {
    if (await this.exists()) throw new InvalidTransitionError(`State already exists for ${this.paths.projectId}`);
    return writeValidatedJson(this.paths.stateFile, WorkflowStateSchema, initialState(this.paths.projectId, this.now()));
  }
}
