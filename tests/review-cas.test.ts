/**
 * Review decisions: compare-and-swap on the review file, decision-first
 * ordering, and replay of recorded decisions on resume (Phase 1 / Task 2).
 */
import { spawn } from "node:child_process";
import { chmod, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ReviewManager } from "../orchestrator/src/review-manager.ts";
import { VersionManager } from "../orchestrator/src/version-manager.ts";
import { ReviewError, ValidationError } from "../shared/errors/index.ts";
import { makeTestEnv, SONG, type TestEnv } from "./helpers/engine.ts";

let env: TestEnv;
beforeEach(async () => {
  env = await makeTestEnv();
});
afterEach(async () => {
  await chmod(env.paths().reviewDir("agent-01"), 0o755).catch(() => undefined);
  await env.cleanup();
});

/** A project whose agent-01 v1 is waiting for review. */
async function waiting(): Promise<string> {
  const { project } = await env.engine.createProject({ song: SONG });
  const outcome = await env.engine.runCurrentStage(project.id);
  expect(outcome.status).toBe("waiting_for_review");
  return project.id;
}

const meta = (id: string, v = 1) => new VersionManager(env.paths(id)).getMeta("agent-01", v);
const reviewJson = async (id: string, v = 1) => JSON.parse(await readFile(env.paths(id).reviewFile("agent-01", v), "utf8"));

describe("review file compare-and-swap", () => {
  it("refuses to decide if the review file changed after it was checked", async () => {
    const id = await waiting();
    const reviews = new ReviewManager(env.paths(id));
    const { token } = await reviews.assertDecidable("agent-01", 1, "reject", "redo");
    const file = env.paths(id).reviewFile("agent-01", 1);
    const doc = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...doc, summary: "changed by someone else" }, null, 2));
    await expect(reviews.decide("agent-01", 1, "reject", "redo", token, null)).rejects.toThrow(/changed since it was checked/);
    // approve must carry the approved bytes, and nothing else may carry them
    await expect(reviews.decide("agent-01", 1, "approve", null, token, null)).rejects.toThrow(/approvedOutputs/);
    expect((await reviewJson(id)).decision).toBeNull();
  });

  it("records exactly which output bytes were approved", async () => {
    const id = await waiting();
    await env.engine.review(id, "approve", null);
    const review = await reviewJson(id);
    const m = await meta(id);
    expect(m.locked).toBe(true);
    expect(review.approvedOutputs).toEqual(m.outputs);
  });

  it("does not record approvedOutputs for reject/revise, and never locks the version", async () => {
    const id = await waiting();
    await env.engine.review(id, "reject", "start over");
    expect((await reviewJson(id)).approvedOutputs ?? null).toBeNull();
    expect((await meta(id)).locked).toBe(false);
  });
});

describe("missing output files (F1)", () => {
  it("approve reports a deleted output as a typed ValidationError naming the file, and changes nothing", async () => {
    const id = await waiting();
    await rm(path.join(env.paths(id).outputDir("agent-01", 1), "script.md"));
    const err = await env.engine.review(id, "approve", null).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe("VALIDATION_FAILED");
    expect((err as ValidationError).message).toMatch(/Cannot approve agent-01 v1/);
    expect((err as ValidationError).issues.join("\n")).toMatch(/script\.md: missing/);
    expect((await meta(id)).locked).toBe(false);
    expect((await reviewJson(id)).decision).toBeNull();
    expect((await env.engine.status(id)).state.stages["agent-01"].status).toBe("waiting_for_review");
  });

  it("replaying a recorded approval reports a deleted output as a typed ValidationError", async () => {
    const id = await waiting();
    const p = env.paths(id);
    const reviews = new ReviewManager(p);
    const { token } = await reviews.assertDecidable("agent-01", 1, "approve", null);
    const outputs = await new VersionManager(p).fileRecords((await meta(id)).outputs.map((o) => o.path));
    await reviews.decide("agent-01", 1, "approve", null, token, outputs);
    await rm(path.join(p.outputDir("agent-01", 1), "script.md"));
    const err = await env.engine.resume(id, { run: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues.join("\n")).toMatch(/script\.md: missing/);
    expect((await meta(id)).locked).toBe(false);
  });
});

describe("decision-first ordering", () => {
  it("a decision that cannot be recorded leaves the version unlocked and state unchanged", async () => {
    const id = await waiting();
    if (process.getuid?.() === 0) return;
    await chmod(env.paths(id).reviewDir("agent-01"), 0o555); // review file cannot be replaced
    await expect(env.engine.review(id, "approve", null)).rejects.toThrow();
    await chmod(env.paths(id).reviewDir("agent-01"), 0o755);
    expect((await meta(id)).locked).toBe(false);
    const { state } = await env.engine.status(id);
    expect(state.stages["agent-01"].status).toBe("waiting_for_review");
    expect((await reviewJson(id)).decision).toBeNull();
  });
});

describe("replaying a recorded decision on resume", () => {
  it("crash after the decision was recorded: resume validates, locks and lets the next stage run", async () => {
    const id = await waiting();
    const reviews = new ReviewManager(env.paths(id));
    const { token } = await reviews.assertDecidable("agent-01", 1, "approve", null);
    const outputs = await new VersionManager(env.paths(id)).fileRecords((await meta(id)).outputs.map((o) => o.path));
    await reviews.decide("agent-01", 1, "approve", null, token, outputs); // ...crash here
    const res = await env.engine.resume(id, { run: false });
    expect(res.actions.join("\n")).toMatch(/replayed recorded decision "approve"/);
    expect(res.state.currentStage).toBe("agent-02");
    expect((await meta(id)).locked).toBe(true);
    expect((await env.engine.runCurrentStage(id)).status).toBe("waiting_for_review");
  });

  it("crash after the version was locked: resume completes the transition", async () => {
    const id = await waiting();
    const reviews = new ReviewManager(env.paths(id));
    const versions = new VersionManager(env.paths(id));
    const { token } = await reviews.assertDecidable("agent-01", 1, "approve", null);
    const outputs = await versions.fileRecords((await meta(id)).outputs.map((o) => o.path));
    await reviews.decide("agent-01", 1, "approve", null, token, outputs);
    await versions.lock("agent-01", 1, outputs); // ...crash here
    const res = await env.engine.resume(id, { run: false });
    expect(res.state.currentStage).toBe("agent-02");
    expect((await env.engine.runCurrentStage(id)).status).toBe("waiting_for_review");
  });

  it("a hand-written approval of invalid outputs is refused and changes nothing", async () => {
    const id = await waiting();
    const p = env.paths(id);
    await writeFile(path.join(p.outputDir("agent-01", 1), "storyboard.json"), "{}");
    const doc = await reviewJson(id);
    await writeFile(p.reviewFile("agent-01", 1), JSON.stringify({ ...doc, status: "approved", decision: "approve", reviewedAt: doc.createdAt }));
    await expect(env.engine.resume(id, { run: false })).rejects.toBeInstanceOf(ValidationError);
    const { state } = await env.engine.status(id);
    expect(state.stages["agent-01"].status).toBe("waiting_for_review");
    expect((await meta(id)).locked).toBe(false);
  });

  it("refuses to replay an approval if the approved bytes changed after the decision", async () => {
    const id = await waiting();
    const p = env.paths(id);
    const reviews = new ReviewManager(p);
    const { token } = await reviews.assertDecidable("agent-01", 1, "approve", null);
    const outputs = await new VersionManager(p).fileRecords((await meta(id)).outputs.map((o) => o.path));
    await reviews.decide("agent-01", 1, "approve", null, token, outputs);
    const script = path.join(p.outputDir("agent-01", 1), "script.md");
    await writeFile(script, `${await readFile(script, "utf8")}\nEdited after approval.\n`); // still valid content
    const err = await env.engine.resume(id, { run: false }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).issues.join("\n")).toMatch(/script\.md/);
    expect((await meta(id)).locked).toBe(false);
    expect((await env.engine.status(id)).state.stages["agent-01"].status).toBe("waiting_for_review");
  });

  it("an already-recorded decision cannot be decided again", async () => {
    const id = await waiting();
    const reviews = new ReviewManager(env.paths(id));
    const { token } = await reviews.assertDecidable("agent-01", 1, "reject", "x");
    await reviews.decide("agent-01", 1, "reject", "redo", token, null);
    await expect(reviews.assertDecidable("agent-01", 1, "approve", null)).rejects.toBeInstanceOf(ReviewError);
    await expect(reviews.decide("agent-01", 1, "approve", null, token, null)).rejects.toBeInstanceOf(ReviewError);
  });
});

describe("concurrent decisions", () => {
  it("in one process: exactly one decision wins, and review file and state agree", async () => {
    const id = await waiting();
    const results = await Promise.allSettled([env.engine.review(id, "approve", null), env.engine.review(id, "reject", "no")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    await expectConsistent(id);
  });

  it("across processes (real CLI): exactly one decision wins, and review file and state agree", async () => {
    const cli = fileURLToPath(new URL("../orchestrator/src/index.ts", import.meta.url));
    for (let trial = 0; trial < 4; trial++) {
      env = await makeTestEnv();
      const id = await waiting();
      const run = (args: string[]): Promise<number> =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, [cli, "review", id, ...args, "--no-continue"], {
            env: { ...process.env, PHAMCA_MODE: "stub", PHAMCA_PROJECTS_DIR: env.dir, LOG_LEVEL: "silent" },
            stdio: "ignore",
          });
          child.on("exit", (code) => resolve(code ?? -1));
        });
      const codes = await Promise.all(
        trial % 2 === 0 ? [run(["approve"]), run(["reject", "--feedback", "no"])] : [run(["reject", "--feedback", "no"]), run(["approve"])],
      );
      expect(codes.filter((c) => c === 0)).toHaveLength(1);
      expect(codes.filter((c) => c !== 0)).toEqual([1]);
      await expectConsistent(id);
      await env.cleanup();
    }
  }, 60_000);
});

async function expectConsistent(id: string): Promise<void> {
  const review = await reviewJson(id);
  const { state } = await env.engine.status(id);
  const m = await meta(id);
  expect(review.decision).not.toBeNull();
  if (review.decision === "approve") {
    expect(state.stages["agent-01"]).toMatchObject({ status: "approved", approvedVersion: 1 });
    expect(m.locked).toBe(true);
    expect(review.approvedOutputs).toEqual(m.outputs);
  } else {
    expect(state.stages["agent-01"]).toMatchObject({ status: "rejected", approvedVersion: null });
    expect(m.locked).toBe(false);
  }
}
