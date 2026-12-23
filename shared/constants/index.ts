/**
 * Workflow constants. Stage order here IS the workflow order; the orchestrator
 * never skips ahead or calls a stage that is not the current one.
 */

export const STAGE_IDS = ["agent-01", "agent-02", "agent-03", "final"] as const;
export type StageId = (typeof STAGE_IDS)[number];

export const AGENT_STATUSES = [
  "pending",
  "running",
  "waiting_for_review",
  "approved",
  "rejected",
  "failed",
] as const;
export type AgentStatus = (typeof AGENT_STATUSES)[number];

export const PROJECT_STATUSES = [
  "created",
  "running",
  "waiting_for_review",
  "completed",
  "failed",
  "cancelled",
] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

export const REVIEW_DECISIONS = ["approve", "reject", "revise"] as const;
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];

/** How a stage run was requested. */
export const RUN_MODES = ["initial", "regenerate", "revise"] as const;
export type RunMode = (typeof RUN_MODES)[number];

export interface StageDefinition {
  id: StageId;
  /** Human label shown in the CLI. */
  label: string;
  /** Folder under the project directory that holds this stage. */
  dir: string;
  /** Files that every successful version must contain. */
  requiredOutputs: readonly string[];
}

export const STAGES: Readonly<Record<StageId, StageDefinition>> = {
  "agent-01": {
    id: "agent-01",
    label: "Agent 01 – Script Writer",
    dir: "agent-01",
    requiredOutputs: ["research.json", "script.md", "storyboard.json", "voice-script.txt"],
  },
  "agent-02": {
    id: "agent-02",
    label: "Agent 02 – Visual Researcher",
    dir: "agent-02",
    requiredOutputs: ["asset-manifest.json"],
  },
  "agent-03": {
    id: "agent-03",
    label: "Agent 03 – Editing Planner (incl. TTS)",
    dir: "agent-03",
    requiredOutputs: ["editing-plan.json"],
  },
  final: {
    id: "final",
    label: "Agent 03 – CapCut Automation Executor",
    dir: "final",
    requiredOutputs: ["execution-report.json"],
  },
};

export const DEFAULT_TARGET_DURATION = { minSec: 120, maxSec: 180 } as const;

export const FILES = {
  project: "project.json",
  workflowState: "workflow-state.json",
  /** Lock v2 directory (docs/LOCKING.md). */
  lockDir: ".locks",
  /** Pre-v2 lock file; only read (it blocks until `phamca unlock --legacy`). */
  legacyLock: ".lock",
  checkpoint: "checkpoints/latest.json",
  checkpointHistory: "checkpoints/history.jsonl",
  workflowLog: "logs/workflow.log",
} as const;

export const PROJECT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{2,63}$/;
export const SCENE_ID_PATTERN = /^scene_\d{2,3}$/;
