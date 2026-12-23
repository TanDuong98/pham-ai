import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StateManager, transitions } from "../orchestrator/src/state-manager.ts";
import { VersionManager } from "../orchestrator/src/version-manager.ts";
import { InvalidTransitionError, ProjectLockedError, ReviewError, ValidationError } from "../shared/errors/index.ts";
import type { AgentContext, StageAgent } from "../shared/types/agent.ts";
import { acquireLock } from "../shared/utils/lock.ts";
import { sha256File } from "../shared/utils/hash.ts";
import { makeTestEnv, SONG, type TestEnv } from "./helpers/engine.ts";
import { spawnHolder } from "./helpers/lock-race.ts";

let env: TestEnv;
afterEach(async () => env?.cleanup());

async function created(e: TestEnv): Promise<string> {
  const { project } = await e.engine.createProject({ song: SONG });
  return project.id;
}

describe("project creation", () => {
  beforeEach(async () => {
    env = await makeTestEnv();
  });

  it("creates an isolated project folder with state, scaffold and checkpoint", async () => {
    const id = await created(env);
    expect(id).toBe("phamca_001");
    const { state } = await env.engine.status(id);
    expect(state).toMatchObject({ status: "created", currentStage: "agent-01", revision: 0 });
    expect((await env.engine.createProject({ song: SONG })).project.id).toBe("phamca_002");
    await expect(env.engine.createProject({ id, song: SONG })).rejects.toThrow(/already exists/);
  });
});

describe("human-in-the-loop workflow", () => {
  beforeEach(async () => {
    env = await makeTestEnv();
  });

  it("pauses after every stage and only advances on APPROVE", async () => {
    const id = await created(env);
    const r1 = await env.engine.runCurrentStage(id);
    expect(r1).toMatchObject({ stage: "agent-01", version: 1, status: "waiting_for_review" });

    // Running again without a decision is refused: no auto-advance.
    await expect(env.engine.runCurrentStage(id)).rejects.toBeInstanceOf(InvalidTransitionError);
    expect((await env.engine.status(id)).state.stages["agent-02"].status).toBe("pending");

    const review = (await env.engine.status(id)).pendingReview;
    expect(review?.outputs).toEqual([
      "agent-01/output/v1/research.json",
      "agent-01/output/v1/script.md",
      "agent-01/output/v1/storyboard.json",
      "agent-01/output/v1/voice-script.txt",
    ]);

    for (const stage of ["agent-01", "agent-02", "agent-03", "final"] as const) {
      if (stage !== "agent-01") expect((await env.engine.runCurrentStage(id)).status).toBe("waiting_for_review");
      const state = await env.engine.review(id, "approve", null);
      expect(state.stages[stage]).toMatchObject({ status: "approved", approvedVersion: 1 });
    }
    const { state } = await env.engine.status(id);
    expect(state.status).toBe("completed");
    await expect(env.engine.review(id, "approve", null)).rejects.toBeInstanceOf(InvalidTransitionError);
  });

  it("REJECT requires feedback and changes nothing when it is missing", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    const before = await readFile(env.paths().stateFile, "utf8");
    await expect(env.engine.review(id, "reject", null)).rejects.toThrow();
    expect(await readFile(env.paths().stateFile, "utf8")).toBe(before);
  });

  it("REJECT/REVISE rerun the same agent into a new version and preserve old versions", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    const v1File = path.join(env.paths().outputDir("agent-01", 1), "storyboard.json");
    const v1Hash = await sha256File(v1File);

    await env.engine.review(id, "revise", "Mở đầu bằng câu hỏi");
    const r2 = await env.engine.runCurrentStage(id);
    expect(r2.version).toBe(2);
    const input2 = JSON.parse(await readFile(env.paths().inputFile("agent-01", 2), "utf8"));
    expect(input2).toMatchObject({ mode: "revise", feedback: "Mở đầu bằng câu hỏi", previousVersion: 1 });
    expect(await readFile(path.join(env.paths().outputDir("agent-01", 2), "script.md"), "utf8")).toContain("Mở đầu bằng câu hỏi");

    await env.engine.review(id, "reject", "start over");
    expect((await env.engine.runCurrentStage(id)).version).toBe(3);

    // v1 untouched; review trail recorded on each version.
    expect(await sha256File(v1File)).toBe(v1Hash);
    const versions = await new VersionManager(env.paths()).list("agent-01");
    expect(versions.map((v) => [v.version, v.mode])).toEqual([[1, "initial"], [2, "revise"], [3, "regenerate"]]);
    const r1 = JSON.parse(await readFile(env.paths().reviewFile("agent-01", 1), "utf8"));
    expect(r1).toMatchObject({ decision: "revise", status: "revision_requested" });
    // Unrelated agents never ran.
    expect((await env.engine.status(id)).state.stages["agent-02"].version).toBe(0);
  });

  it("re-validates reviewer edits on approval and flags them", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    const scriptFile = path.join(env.paths().outputDir("agent-01", 1), "script.md");
    await writeFile(scriptFile, "# Edited by the reviewer\n");
    await env.engine.review(id, "approve", null);
    const meta = await new VersionManager(env.paths()).getMeta("agent-01", 1);
    expect(meta).toMatchObject({ reviewerEdited: true, locked: true });
  });

  it("refuses approval when a reviewer edit breaks the contract", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    const sbFile = path.join(env.paths().outputDir("agent-01", 1), "storyboard.json");
    const sb = JSON.parse(await readFile(sbFile, "utf8"));
    sb.scenes[1].id = sb.scenes[0].id; // duplicate scene id
    await writeFile(sbFile, JSON.stringify(sb));
    await expect(env.engine.review(id, "approve", null)).rejects.toBeInstanceOf(ValidationError);
    expect((await env.engine.status(id)).state.stages["agent-01"].status).toBe("waiting_for_review");
  });

  it("blocks downstream work if an approved output is modified afterwards", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    await env.engine.review(id, "approve", null);
    await env.engine.runCurrentStage(id); // agent-02 v1
    await env.engine.review(id, "reject", "different images"); // agent-02 needs a rerun
    await writeFile(path.join(env.paths().outputDir("agent-01", 1), "voice-script.txt"), "tampered");
    await expect(env.engine.runCurrentStage(id)).rejects.toThrow(/changed after approval/);
  });

  it("cancel is terminal", async () => {
    const id = await created(env);
    await env.engine.cancel(id);
    await expect(env.engine.runCurrentStage(id)).rejects.toThrow(/cancelled/);
  });
});

describe("failures and validation", () => {
  it("a failing agent marks the stage failed; a retry creates a new version", async () => {
    let calls = 0;
    const flaky: StageAgent = {
      stage: "agent-01",
      implementation: "flaky",
      async run(ctx: AgentContext) {
        calls += 1;
        if (calls === 1) throw new Error("network down");
        const { StubWriterAgent } = await import("../agents/writer/src/stub-writer.ts");
        return new StubWriterAgent().run(ctx);
      },
    };
    env = await makeTestEnv({ agents: { "agent-01": flaky } });
    const id = await created(env);
    const r1 = await env.engine.runCurrentStage(id);
    expect(r1.status).toBe("failed");
    expect(r1.errors[0]).toMatch(/network down/);
    const s = (await env.engine.status(id)).state;
    expect(s.status).toBe("failed");
    expect((await new VersionManager(env.paths()).getMeta("agent-01", 1)).status).toBe("failed");

    const r2 = await env.engine.runCurrentStage(id);
    expect(r2).toMatchObject({ status: "waiting_for_review", version: 2 });
  });

  it("invalid agent output never reaches review", async () => {
    const broken: StageAgent = {
      stage: "agent-01",
      implementation: "broken",
      async run(ctx) {
        for (const f of ["research.json", "script.md", "storyboard.json", "voice-script.txt"]) {
          await writeFile(path.join(ctx.outputDir, f), f.endsWith(".json") ? '{"nope":true}' : "x");
        }
        return { outputs: ["research.json", "script.md", "storyboard.json", "voice-script.txt"], summary: null, tokenUsage: null };
      },
    };
    env = await makeTestEnv({ agents: { "agent-01": broken } });
    const id = await created(env);
    const r = await env.engine.runCurrentStage(id);
    expect(r.status).toBe("failed");
    expect(r.errors.join("\n")).toMatch(/storyboard.json/);
    expect((await env.engine.status(id)).pendingReview).toBeNull();
  });
});

describe("recovery", () => {
  beforeEach(async () => {
    env = await makeTestEnv();
  });

  it("abandons an interrupted run and reruns it as a new version", async () => {
    const id = await created(env);
    // Simulate a crash right after the stage started.
    const sm = new StateManager(env.paths());
    const vm = new VersionManager(env.paths());
    await vm.create("agent-01", 1, { mode: "initial", previousVersion: null, implementation: "stub" });
    await sm.save(transitions.startStage(await sm.load(), "agent-01", 1, sm.now()));

    const res = await env.engine.resume(id);
    expect(res.actions[0]).toMatch(/abandoned/);
    expect(res.run).toMatchObject({ status: "waiting_for_review", version: 2 });
    expect((await vm.getMeta("agent-01", 1)).status).toBe("abandoned");
  });

  it("finishes bookkeeping when outputs were complete before the crash", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    // Roll state back to "running" as if the process died before saving.
    const sm = new StateManager(env.paths());
    const s = await sm.load();
    await sm.save({ ...s, status: "running", stages: { ...s.stages, "agent-01": { ...s.stages["agent-01"], status: "running" } } });

    const res = await env.engine.resume(id, { run: false });
    expect(res.actions[0]).toMatch(/moved to waiting_for_review/);
    expect(res.state.stages["agent-01"].status).toBe("waiting_for_review");
  });

  it("replays a decision recorded in the review file but not in state", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    const reviewFile = env.paths().reviewFile("agent-01", 1);
    const review = JSON.parse(await readFile(reviewFile, "utf8"));
    await writeFile(reviewFile, JSON.stringify({ ...review, status: "approved", decision: "approve", reviewedAt: review.createdAt }));
    const res = await env.engine.resume(id, { run: false });
    expect(res.actions[0]).toMatch(/replayed/);
    expect(res.state.currentStage).toBe("agent-02");
    // The replayed approval must also lock the version so the next stage can consume it.
    expect((await new VersionManager(env.paths()).getMeta("agent-01", 1)).locked).toBe(true);
    expect((await env.engine.runCurrentStage(id)).status).toBe("waiting_for_review");
  });

  it("refuses to work on a project locked by another live process", async () => {
    const id = await created(env);
    const lock = await acquireLock(env.paths().lock, "other");
    try {
      // Same PID holds it here, so the engine must still refuse.
      await expect(env.engine.runCurrentStage(id)).rejects.toBeInstanceOf(ProjectLockedError);
    } finally {
      await lock.release();
    }
  });

  it("refuses to work while a different process holds the project lock", async () => {
    const id = await created(env);
    const holder = await spawnHolder(env.paths().lock.dir);
    try {
      await expect(env.engine.runCurrentStage(id)).rejects.toThrow(new RegExp(`locked by process ${holder.pid}`));
      const { state } = await env.engine.status(id);
      expect(state).toMatchObject({ status: "created", revision: 0 });
    } finally {
      await holder.crash();
    }
    // The crashed holder's lock is stale (same host, pid dead) and is taken over.
    expect((await env.engine.runCurrentStage(id)).status).toBe("waiting_for_review");
  });

  it("treats a pre-v2 .lock file as blocking", async () => {
    const id = await created(env);
    await writeFile(env.paths().lock.legacyFile!, JSON.stringify({ pid: 999_999_9, acquiredAt: "x", command: "run" }));
    await expect(env.engine.runCurrentStage(id)).rejects.toThrow(/legacy-lock/);
  });

  it("refuses a decision on an already-decided review", async () => {
    const id = await created(env);
    await env.engine.runCurrentStage(id);
    const rm = (await import("../orchestrator/src/review-manager.ts")).ReviewManager;
    const reviews = new rm(env.paths());
    const { token } = await reviews.assertDecidable("agent-01", 1, "approve", null);
    const outputs = await new VersionManager(env.paths()).fileRecords((await new VersionManager(env.paths()).getMeta("agent-01", 1)).outputs.map((o) => o.path));
    await reviews.decide("agent-01", 1, "approve", null, token, outputs);
    await expect(reviews.assertDecidable("agent-01", 1, "reject", "x")).rejects.toBeInstanceOf(ReviewError);
    await expect(reviews.decide("agent-01", 1, "reject", "x", token, null)).rejects.toBeInstanceOf(ReviewError);
  });
});
