/**
 * Agent registry: which implementation runs each stage, by mode.
 *
 *            live                         stub
 * agent-01   ClaudeWriterAgent            StubWriterAgent
 * agent-02   LocalInboxResearcherAgent    StubResearcherAgent
 * agent-03   EditingPlannerAgent          EditingPlannerAgent (deterministic in both)
 * final      CapCutExecutorAgent          StubExecutorAgent
 */
import type { AgentRegistry } from "../shared/types/agent.ts";
import { CapCutExecutorAgent, EditingPlannerAgent, StubExecutorAgent } from "./editor/src/index.ts";
import { LocalInboxResearcherAgent, StubResearcherAgent } from "./researcher/src/index.ts";
import { ClaudeWriterAgent, StubWriterAgent } from "./writer/src/index.ts";

export function createAgentRegistry(mode: "live" | "stub"): AgentRegistry {
  if (mode === "stub") {
    return {
      "agent-01": new StubWriterAgent(),
      "agent-02": new StubResearcherAgent(),
      "agent-03": new EditingPlannerAgent(),
      final: new StubExecutorAgent(),
    };
  }
  return {
    "agent-01": new ClaudeWriterAgent(),
    "agent-02": new LocalInboxResearcherAgent(),
    "agent-03": new EditingPlannerAgent(),
    final: new CapCutExecutorAgent(),
  };
}
