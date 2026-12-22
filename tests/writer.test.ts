import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod/v4";
import { ClaudeWriterAgent } from "../agents/writer/src/claude-writer.ts";
import { stubDraft } from "../agents/writer/src/stub-writer.ts";
import type { AiClient, StructuredRequest } from "../services/ai/ai-client.ts";
import { makeTestEnv, SONG, type TestEnv } from "./helpers/engine.ts";

class FakeAi implements AiClient {
  requests: StructuredRequest<z.ZodType>[] = [];
  async generateStructured<S extends z.ZodType>(req: StructuredRequest<S>) {
    this.requests.push(req);
    const draft = stubDraft({
      project: { id: "phamca_001", song: SONG, requirements: { targetDuration: { minSec: 120, maxSec: 180 } } } as never,
      version: this.requests.length,
      feedback: null,
      mode: "initial",
    });
    return {
      data: req.schema.parse(draft) as z.infer<S>,
      usage: { requests: 1, inputTokens: 1200, outputTokens: 3400, cacheReadInputTokens: 900, cacheCreationInputTokens: 0 },
      model: "claude-opus-5-5",
      stopReason: "end_turn",
    };
  }
}

let env: TestEnv;
afterEach(async () => env?.cleanup());

describe("Claude writer agent (fake AI client)", () => {
  it("makes exactly one structured call per run and tracks tokens in state", async () => {
    const ai = new FakeAi();
    env = await makeTestEnv({ agents: { "agent-01": new ClaudeWriterAgent() }, services: { ai: () => ai } });
    const { project } = await env.engine.createProject({ song: { ...SONG, notes: "Viết năm 1961" } });
    const r = await env.engine.runCurrentStage(project.id);
    expect(r.status).toBe("waiting_for_review");
    expect(ai.requests).toHaveLength(1);
    expect(ai.requests[0]!.system).toContain("Pham Ca");
    expect(ai.requests[0]!.user).toContain("Viết năm 1961");
    expect(ai.requests[0]!.user).not.toContain("Previous storyboard");

    const { state } = await env.engine.status(project.id);
    expect(state.tokenUsage).toMatchObject({ requests: 1, inputTokens: 1200, outputTokens: 3400, cacheReadInputTokens: 900 });

    const voice = await readFile(path.join(env.paths(project.id).outputDir("agent-01", 1), "voice-script.txt"), "utf8");
    expect(voice.split("\n\n")).toHaveLength(6); // derived deterministically from scene narration
  });

  it("sends previous outputs + feedback on REVISE, and only feedback + storyboard on REJECT", async () => {
    const ai = new FakeAi();
    env = await makeTestEnv({ agents: { "agent-01": new ClaudeWriterAgent() }, services: { ai: () => ai } });
    const { project } = await env.engine.createProject({ song: SONG });
    await env.engine.runCurrentStage(project.id);

    await env.engine.review(project.id, "revise", "Đổi câu mở đầu");
    await env.engine.runCurrentStage(project.id);
    const revise = ai.requests[1]!.user;
    expect(revise).toContain("REVISE version 1");
    expect(revise).toContain("Đổi câu mở đầu");
    expect(revise).toContain("Previous storyboard.json");
    expect(revise).toContain("Previous script.md");

    await env.engine.review(project.id, "reject", "Sai hướng");
    await env.engine.runCurrentStage(project.id);
    const regen = ai.requests[2]!.user;
    expect(regen).toContain("REGENERATE version 2");
    expect(regen).not.toContain("Previous script.md");

    expect((await env.engine.status(project.id)).state.tokenUsage.requests).toBe(3);
  });
});
