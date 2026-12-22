import { describe, expect, it } from "vitest";
import { initialState, isRunnable, nextStageId, transitions } from "../orchestrator/src/state-manager.ts";
import { InvalidTransitionError } from "../shared/errors/index.ts";
import type { WorkflowState } from "../schemas/workflow-state.schema.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const usage = { requests: 1, inputTokens: 100, outputTokens: 50, cacheReadInputTokens: 10, cacheCreationInputTokens: 0 };

function waiting01(): WorkflowState {
  const s = transitions.startStage(initialState("phamca_001", NOW), "agent-01", 1, NOW);
  return transitions.completeStage(s, "agent-01", 1, usage, NOW);
}

describe("workflow state machine", () => {
  it("starts at agent-01 with everything pending", () => {
    const s = initialState("phamca_001", NOW);
    expect(s.status).toBe("created");
    expect(s.currentStage).toBe("agent-01");
    expect(Object.values(s.stages).every((st) => st.status === "pending" && st.version === 0)).toBe(true);
    expect(isRunnable(s)).toBe(true);
  });

  it("orders stages agent-01 → agent-02 → agent-03 → final", () => {
    expect(nextStageId("agent-01")).toBe("agent-02");
    expect(nextStageId("agent-03")).toBe("final");
    expect(nextStageId("final")).toBeNull();
  });

  it("run → waiting_for_review pauses the project and accumulates tokens", () => {
    const s = waiting01();
    expect(s.status).toBe("waiting_for_review");
    expect(s.stages["agent-01"].status).toBe("waiting_for_review");
    expect(s.tokenUsage.inputTokens).toBe(100);
    expect(s.stages["agent-01"].tokenUsage.outputTokens).toBe(50);
    expect(isRunnable(s)).toBe(false);
  });

  it("never starts the next stage without approval", () => {
    const s = waiting01();
    expect(() => transitions.startStage(s, "agent-02", 1, NOW)).toThrow(InvalidTransitionError);
  });

  it("APPROVE records approvedVersion and moves to the next stage", () => {
    const s = transitions.applyDecision(waiting01(), "agent-01", "approve", null, NOW);
    expect(s.stages["agent-01"]).toMatchObject({ status: "approved", approvedVersion: 1 });
    expect(s.currentStage).toBe("agent-02");
    expect(s.status).toBe("running");
    expect(isRunnable(s)).toBe(true);
  });

  it("REJECT requires feedback and queues a regenerate run of the same stage", () => {
    expect(() => transitions.applyDecision(waiting01(), "agent-01", "reject", "  ", NOW)).toThrow(/feedback/);
    const s = transitions.applyDecision(waiting01(), "agent-01", "reject", "too long", NOW);
    expect(s.currentStage).toBe("agent-01");
    expect(s.stages["agent-01"]).toMatchObject({
      status: "rejected",
      approvedVersion: null,
      pendingRequest: { mode: "regenerate", feedback: "too long", baseVersion: 1 },
    });
  });

  it("REVISE queues a revise run based on the reviewed version", () => {
    const s = transitions.applyDecision(waiting01(), "agent-01", "revise", "shorter intro", NOW);
    expect(s.stages["agent-01"].pendingRequest).toEqual({ mode: "revise", feedback: "shorter intro", baseVersion: 1 });
    const rerun = transitions.startStage(s, "agent-01", 2, NOW);
    expect(rerun.stages["agent-01"].status).toBe("running");
  });

  it("rejects version reuse and out-of-order stages", () => {
    const rejected = transitions.applyDecision(waiting01(), "agent-01", "reject", "x", NOW);
    expect(() => transitions.startStage(rejected, "agent-01", 1, NOW)).toThrow(/greater/);
    expect(() => transitions.startStage(initialState("phamca_001", NOW), "agent-03", 1, NOW)).toThrow(/not the current stage/);
  });

  it("failure keeps the pending request so a retry reuses mode and feedback", () => {
    const revising = transitions.applyDecision(waiting01(), "agent-01", "revise", "fix", NOW);
    const running = transitions.startStage(revising, "agent-01", 2, NOW);
    const failed = transitions.failStage(running, "agent-01", { code: "AGENT_FAILED", message: "boom" }, null, NOW);
    expect(failed.status).toBe("failed");
    expect(failed.stages["agent-01"].pendingRequest?.mode).toBe("revise");
    expect(failed.stages["agent-01"].lastError?.message).toBe("boom");
    expect(isRunnable(failed)).toBe(true);
  });

  it("approving the final stage completes the project; completed/cancelled are terminal", () => {
    let s = initialState("phamca_001", NOW);
    for (const stage of ["agent-01", "agent-02", "agent-03", "final"] as const) {
      s = transitions.startStage(s, stage, 1, NOW);
      s = transitions.completeStage(s, stage, 1, null, NOW);
      s = transitions.applyDecision(s, stage, "approve", null, NOW);
    }
    expect(s.status).toBe("completed");
    expect(s.currentStage).toBeNull();
    expect(() => transitions.cancel(s, NOW)).toThrow(InvalidTransitionError);
    const cancelled = transitions.cancel(initialState("phamca_002", NOW), NOW);
    expect(() => transitions.startStage(cancelled, "agent-01", 1, NOW)).toThrow(/cancelled/);
  });

  it("cannot review a stage that is not waiting", () => {
    expect(() => transitions.applyDecision(initialState("phamca_001", NOW), "agent-01", "approve", null, NOW)).toThrow(/waiting_for_review/);
  });
});
