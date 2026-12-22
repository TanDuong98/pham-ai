#!/usr/bin/env node
/**
 * Pham Ca AI – Orchestrator CLI.
 *
 *   pnpm phamca create --song "..." --artist "..." [--id phamca_001] [--year 1990]
 *                      [--notes "..."] [--lyrics ./lyrics.txt] [--music ./music.mp3]
 *                      [--min-sec 120] [--max-sec 180] [--language vi] [--no-run]
 *   pnpm phamca list
 *   pnpm phamca status  <projectId> [--json]
 *   pnpm phamca run     <projectId>
 *   pnpm phamca review  <projectId> approve|reject|revise [--feedback "..."] [--no-continue]
 *   pnpm phamca resume  <projectId> [--no-run]
 *   pnpm phamca cancel  <projectId>
 *   pnpm phamca history <projectId>
 *   pnpm phamca hs      ping|status|open-capcut|screenshot [--out file.png]
 *
 * Exit codes: 0 ok · 1 error · 2 stage ran but failed validation/execution.
 */
import path from "node:path";
import { parseArgs } from "node:util";
import { createAgentRegistry } from "../../agents/index.ts";
import { REVIEW_DECISIONS, STAGES, type ReviewDecision, type StageId } from "../../shared/constants/index.ts";
import { PhamCaError, ValidationError, errorMessage } from "../../shared/errors/index.ts";
import { loadConfig, type AppConfig } from "../../shared/utils/config.ts";
import { ensureDir } from "../../shared/utils/fs-json.ts";
import { createServices } from "../../services/index.ts";
import { CheckpointManager } from "./checkpoint-manager.ts";
import { WorkflowEngine, type StageRunOutcome } from "./workflow-engine.ts";
import { ProjectPaths } from "../../shared/utils/paths.ts";
import { isRunnable } from "./state-manager.ts";

const USAGE = `Usage: pnpm phamca <command> [options]

Commands:
  create  --song <title> --artist <name> [--id <id>] [--year N] [--notes <text>]
          [--lyrics <file>] [--music <file>] [--min-sec N] [--max-sec N]
          [--language vi] [--no-run]           Create a project, then run Agent 01
  list                                         List projects
  status  <id> [--json]                        Show state and files awaiting review
  run     <id>                                 Run the current stage (if runnable)
  review  <id> approve|reject|revise [--feedback <text>] [--no-continue]
                                               Decide on the version under review
  resume  <id> [--no-run]                      Recover an interrupted workflow and continue
  cancel  <id>                                 Cancel the project
  history <id>                                 Show the checkpoint journal
  hs      ping|status|open-capcut|screenshot [--out <file.png>]
                                               Talk to the Hammerspoon bridge

Environment: see .env.example (PHAMCA_MODE=live|stub, PHAMCA_PROJECTS_DIR, ...)`;

const out = (s = ""): void => {
  process.stdout.write(`${s}\n`);
};

function makeEngine(config: AppConfig): WorkflowEngine {
  return new WorkflowEngine({
    projectsDir: config.projectsDir,
    agents: createAgentRegistry(config.mode),
    services: createServices(config),
  });
}

function printOutcome(o: StageRunOutcome): number {
  const label = STAGES[o.stage].label;
  if (o.status === "waiting_for_review") {
    out(`✔ ${label} produced v${o.version} — WAITING FOR YOUR REVIEW`);
    if (o.tokenUsage) out(`  tokens: in ${o.tokenUsage.inputTokens} / out ${o.tokenUsage.outputTokens} (cache read ${o.tokenUsage.cacheReadInputTokens})`);
    for (const w of o.warnings) out(`  ⚠ ${w}`);
    out(`  review file: ${o.reviewFile}`);
    return 0;
  }
  out(`✖ ${label} v${o.version} FAILED`);
  for (const e of o.errors) out(`  - ${e}`);
  out(`  Fix the cause, then: pnpm phamca run <id>   (a new version will be created)`);
  return 2;
}

async function printStatus(engine: WorkflowEngine, projectsDir: string, projectId: string, json: boolean): Promise<void> {
  const report = await engine.status(projectId);
  if (json) {
    out(JSON.stringify(report, null, 2));
    return;
  }
  const { project, state, pendingReview } = report;
  out(`${project.title}  [${project.id}]`);
  out(`status: ${state.status}   current stage: ${state.currentStage ?? "—"}   tokens: in ${state.tokenUsage.inputTokens} / out ${state.tokenUsage.outputTokens}`);
  out("");
  for (const stage of Object.keys(STAGES) as StageId[]) {
    const s = state.stages[stage];
    const marker = stage === state.currentStage ? "▶" : " ";
    const approved = s.approvedVersion ? ` approved=v${s.approvedVersion}` : "";
    const pending = s.pendingRequest ? ` next=${s.pendingRequest.mode}` : "";
    out(`${marker} ${STAGES[stage].label.padEnd(42)} ${s.status.padEnd(19)} v${s.version}${approved}${pending}`);
    if (s.lastError && s.status === "failed") out(`    last error: ${s.lastError.message}`);
  }
  if (pendingReview) {
    out("");
    out(`Review ${pendingReview.stage} v${pendingReview.version}:`);
    if (pendingReview.summary) out(`  ${pendingReview.summary}`);
    out("  Open these files:");
    const base = path.relative(process.cwd(), path.join(projectsDir, project.id)) || ".";
    for (const f of pendingReview.outputs) out(`    ${base}/${f}`);
    for (const w of pendingReview.validation.warnings) out(`  ⚠ ${w}`);
    out("");
    out(`  pnpm phamca review ${project.id} approve`);
    out(`  pnpm phamca review ${project.id} revise --feedback "what to change"`);
    out(`  pnpm phamca review ${project.id} reject --feedback "why, and what to do instead"`);
  } else if (isRunnable(state)) {
    out("");
    out(`Next: pnpm phamca run ${project.id}`);
  }
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      song: { type: "string" },
      artist: { type: "string" },
      id: { type: "string" },
      title: { type: "string" },
      year: { type: "string" },
      notes: { type: "string" },
      lyrics: { type: "string" },
      music: { type: "string" },
      language: { type: "string" },
      "min-sec": { type: "string" },
      "max-sec": { type: "string" },
      feedback: { type: "string", short: "f" },
      "no-continue": { type: "boolean" },
      "no-run": { type: "boolean" },
      json: { type: "boolean" },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, arg1, arg2] = positionals;
  if (!command || values.help) {
    out(USAGE);
    return command ? 0 : 1;
  }

  const config = loadConfig();
  const engine = makeEngine(config);
  const needId = (): string => {
    if (!arg1) throw new ValidationError(`'${command}' needs a project id`);
    return arg1;
  };

  switch (command) {
    case "create": {
      if (!values.song || !values.artist) throw new ValidationError("create needs --song and --artist");
      const minSec = values["min-sec"] ? Number(values["min-sec"]) : undefined;
      const maxSec = values["max-sec"] ? Number(values["max-sec"]) : undefined;
      const { project } = await engine.createProject({
        ...(values.id ? { id: values.id } : {}),
        ...(values.title ? { title: values.title } : {}),
        song: {
          title: values.song,
          artist: values.artist,
          ...(values.year ? { year: Number(values.year) } : {}),
          ...(values.notes ? { notes: values.notes } : {}),
        },
        requirements: {
          targetDuration: { minSec: minSec ?? 120, maxSec: maxSec ?? 180 },
          ...(values.language ? { narrationLanguage: values.language } : {}),
        },
        attachments: {
          ...(values.lyrics ? { lyricsFile: path.resolve(values.lyrics) } : {}),
          ...(values.music ? { musicFile: path.resolve(values.music) } : {}),
        },
      });
      out(`Created ${project.id} at ${path.join(config.projectsDir, project.id)} (mode: ${config.mode})`);
      if (values["no-run"]) {
        out(`Next: pnpm phamca run ${project.id}`);
        return 0;
      }
      return printOutcome(await engine.runCurrentStage(project.id));
    }
    case "list": {
      const projects = await engine.listProjects();
      if (projects.length === 0) out("No projects.");
      for (const p of projects) out(`${p.id.padEnd(16)} ${p.status.padEnd(19)} ${(p.currentStage ?? "—").padEnd(9)} ${p.title}`);
      return 0;
    }
    case "status":
      await printStatus(engine, config.projectsDir, needId(), values.json ?? false);
      return 0;
    case "run":
      return printOutcome(await engine.runCurrentStage(needId()));
    case "review": {
      const id = needId();
      const decision = arg2 as ReviewDecision | undefined;
      if (!decision || !REVIEW_DECISIONS.includes(decision)) {
        throw new ValidationError(`review needs a decision: ${REVIEW_DECISIONS.join(" | ")}`);
      }
      const state = await engine.review(id, decision, values.feedback ?? null);
      out(`Recorded ${decision.toUpperCase()}. Project status: ${state.status}${state.currentStage ? `, current stage: ${state.currentStage}` : ""}.`);
      if (state.status === "completed") {
        out("🎬 Project COMPLETED.");
        return 0;
      }
      if (values["no-continue"]) {
        out(`Next: pnpm phamca run ${id}`);
        return 0;
      }
      return printOutcome(await engine.runCurrentStage(id));
    }
    case "resume": {
      const res = await engine.resume(needId(), { run: !values["no-run"] });
      if (res.actions.length === 0) out("Nothing to recover.");
      for (const a of res.actions) out(`↺ ${a}`);
      if (res.run) return printOutcome(res.run);
      out(`Project status: ${res.state.status}, current stage: ${res.state.currentStage ?? "—"}`);
      return 0;
    }
    case "cancel": {
      const state = await engine.cancel(needId());
      out(`Project ${state.projectId} cancelled.`);
      return 0;
    }
    case "history": {
      const id = needId();
      const history = await new CheckpointManager(new ProjectPaths(config.projectsDir, id)).history();
      for (const c of history) out(`${c.at}  ${c.event.padEnd(18)} ${(c.stage ?? "").padEnd(9)} ${c.version !== null ? `v${c.version}` : ""} ${c.details ? JSON.stringify(c.details) : ""}`);
      return 0;
    }
    case "hs":
      return hammerspoon(config, arg1, values.out);
    default:
      out(USAGE);
      return 1;
  }
}

async function hammerspoon(config: AppConfig, sub: string | undefined, outFile: string | undefined): Promise<number> {
  const client = createServices(config).automation();
  const commands: Record<string, () => Promise<unknown>> = {
    ping: () => client.send("ping"),
    status: () => client.send("get_status"),
    "open-capcut": () => client.send("open_capcut"),
    screenshot: async () => {
      const file = path.resolve(outFile ?? path.join(config.projectsDir, "_screenshots", `screen-${Date.now()}.png`));
      await ensureDir(path.dirname(file));
      return client.send("screenshot", { path: file });
    },
  };
  const fn = sub ? commands[sub] : undefined;
  if (!fn) throw new ValidationError(`hs needs one of: ${Object.keys(commands).join(", ")}`);
  const res = (await fn()) as { ok: boolean };
  out(JSON.stringify(res, null, 2));
  return res.ok ? 0 : 2;
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof PhamCaError) {
      process.stderr.write(`✖ [${err.code}] ${err.message}\n`);
      if (err instanceof ValidationError) for (const i of err.issues) process.stderr.write(`  - ${i}\n`);
    } else {
      process.stderr.write(`✖ ${errorMessage(err)}\n${(err as Error).stack ?? ""}\n`);
    }
    process.exitCode = 1;
  },
);
