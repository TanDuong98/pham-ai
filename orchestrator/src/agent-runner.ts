/**
 * Runs one stage agent in isolation: times it, guards its output contract
 * (files must exist inside the version dir), and normalises errors. The
 * runner knows nothing about workflow state; the engine owns that.
 */
import path from "node:path";
import { AgentError, PhamCaError } from "../../shared/errors/index.ts";
import type { AgentContext, AgentResult, StageAgent } from "../../shared/types/agent.ts";
import { isNonEmptyFile } from "../../shared/utils/fs-json.ts";

export interface AgentRunOutcome {
  result: AgentResult;
  durationMs: number;
}

export async function runAgent(agent: StageAgent, ctx: AgentContext): Promise<AgentRunOutcome> {
  if (agent.stage !== ctx.stage) {
    throw new AgentError(`Agent for ${agent.stage} cannot run stage ${ctx.stage}`);
  }
  const started = performance.now();
  ctx.logger.info({ stage: ctx.stage, version: ctx.version, mode: ctx.mode, implementation: agent.implementation }, "agent started");
  let result: AgentResult;
  try {
    result = await agent.run(ctx);
  } catch (err) {
    if (err instanceof PhamCaError) throw err;
    throw new AgentError(`${ctx.stage} agent crashed: ${(err as Error).message}`, undefined, { cause: err });
  }
  for (const name of result.outputs) {
    const abs = path.resolve(ctx.outputDir, name);
    if (!abs.startsWith(ctx.outputDir + path.sep)) throw new AgentError(`Agent output escapes its version directory: ${name}`);
    if (!(await isNonEmptyFile(abs))) throw new AgentError(`Agent reported output ${name} but the file is missing or empty`);
  }
  const durationMs = Math.round(performance.now() - started);
  ctx.logger.info({ stage: ctx.stage, version: ctx.version, durationMs, outputs: result.outputs, tokenUsage: result.tokenUsage }, "agent finished");
  return { result, durationMs };
}
