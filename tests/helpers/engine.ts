import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentRegistry } from "../../agents/index.ts";
import { WorkflowEngine } from "../../orchestrator/src/workflow-engine.ts";
import type { AgentRegistry } from "../../shared/types/agent.ts";
import { loadConfig } from "../../shared/utils/config.ts";
import { silentLogger } from "../../shared/utils/logger.ts";
import { ProjectPaths } from "../../shared/utils/paths.ts";
import { createServices, type Services } from "../../services/index.ts";

export interface TestEnv {
  dir: string;
  engine: WorkflowEngine;
  paths: (id?: string) => ProjectPaths;
  cleanup: () => Promise<void>;
}

export async function makeTestEnv(opts: { agents?: Partial<AgentRegistry>; services?: Partial<Services> } = {}): Promise<TestEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "phamca-test-"));
  const config = loadConfig({ PHAMCA_MODE: "stub", PHAMCA_PROJECTS_DIR: dir });
  const engine = new WorkflowEngine({
    projectsDir: dir,
    agents: { ...createAgentRegistry("stub"), ...opts.agents },
    services: createServices(config, opts.services),
    loggerFactory: () => silentLogger,
  });
  return {
    dir,
    engine,
    paths: (id = "phamca_001") => new ProjectPaths(dir, id),
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export const SONG = { title: "Hạ Trắng", artist: "Trịnh Công Sơn", year: 1961 };
