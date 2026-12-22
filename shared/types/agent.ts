/**
 * Contract between the Orchestrator and stage agents.
 *
 * Agents are plain objects that turn an AgentContext into files inside
 * `ctx.outputDir`. They never read workflow state, never write outside their
 * output dir (except the shared asset/audio stores they own), and never invoke
 * another agent. The Orchestrator validates every output after `run` returns.
 */
import type { Logger } from "pino";
import type { Project } from "../../schemas/project.schema.ts";
import type { TokenUsage } from "../../schemas/common.schema.ts";
import type { Services } from "../../services/index.ts";
import type { RunMode, StageId } from "../constants/index.ts";
import type { ProjectPaths } from "../utils/paths.ts";

export interface UpstreamOutput {
  stage: StageId;
  /** Approved version of the upstream stage. */
  version: number;
  /** Absolute path of that approved version's output directory. */
  dir: string;
}

export interface AgentContext {
  project: Project;
  paths: ProjectPaths;
  stage: StageId;
  version: number;
  /** Absolute, freshly created, empty directory for this version's outputs. */
  outputDir: string;
  mode: RunMode;
  /** Reviewer feedback for regenerate/revise runs. */
  feedback: string | null;
  /** Previous version of this same stage (base for revise, reference for regenerate). */
  previous: { version: number; dir: string } | null;
  /** Approved upstream outputs, keyed by stage. */
  upstream: Partial<Record<StageId, UpstreamOutput>>;
  services: Services;
  logger: Logger;
}

export interface AgentResult {
  /** Output file names relative to ctx.outputDir. */
  outputs: string[];
  /** Extra project-relative paths the reviewer should look at (assets, audio, screenshots). */
  reviewFiles?: string[];
  summary: string | null;
  warnings?: string[];
  tokenUsage: TokenUsage | null;
}

export interface StageAgent {
  readonly stage: StageId;
  /** e.g. "claude", "stub", "deterministic", "local-inbox", "hammerspoon". */
  readonly implementation: string;
  run(ctx: AgentContext): Promise<AgentResult>;
}

export type AgentRegistry = Record<StageId, StageAgent>;
