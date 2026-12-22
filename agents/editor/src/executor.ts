/**
 * Agent 03 / stage "final": CapCut Automation Executor.
 *
 * Implemented and deterministic (no tokens):
 *   ping → open_capcut → poll get_status until CapCut has a window → screenshot
 *
 * PENDING (not implemented; no speculative CapCut UI automation):
 *   create_project, import_assets, execute_editing_plan, save_project, export_video
 *
 * The run therefore ends with status "partial" in live mode, which the
 * validator reports as "final video was not produced", with the pending list.
 */
import path from "node:path";
import { AutomationError, errorMessage } from "../../../shared/errors/index.ts";
import type { AgentContext, AgentResult, StageAgent } from "../../../shared/types/agent.ts";
import { readJson, writeValidatedJson } from "../../../shared/utils/fs-json.ts";
import { isoNow, sleep } from "../../../shared/utils/time.ts";
import { EMPTY_TOKEN_USAGE, SCHEMA_VERSION } from "../../../schemas/common.schema.ts";
import { EditingPlanSchema } from "../../../schemas/editing-plan.schema.ts";
import {
  ExecutionReportSchema,
  type AutomationCommand,
  type ExecutionReport,
  type ExecutionStep,
} from "../../../schemas/execution-report.schema.ts";
import type { AutomationClient } from "../../../services/automation/hammerspoon-client.ts";

export const PENDING_CAPCUT_COMMANDS: AutomationCommand[] = [
  "create_project",
  "import_assets",
  "execute_editing_plan",
  "save_project",
  "export_video",
];

export interface ExecutorOptions {
  /** How long to wait for CapCut to show a window after launch. */
  launchTimeoutMs: number;
  pollIntervalMs: number;
}

const DEFAULTS: ExecutorOptions = { launchTimeoutMs: 30_000, pollIntervalMs: 1_000 };

interface CapCutStatus {
  running?: boolean;
  windows?: unknown[];
}

export async function runPocSteps(
  client: AutomationClient,
  screenshotAbs: string,
  screenshotRel: string,
  opts: ExecutorOptions = DEFAULTS,
): Promise<ExecutionStep[]> {
  const steps: ExecutionStep[] = [];
  const step = async (id: string, command: AutomationCommand, args: Record<string, unknown> = {}): Promise<ExecutionStep> => {
    const startedAt = isoNow();
    const t0 = performance.now();
    let s: ExecutionStep;
    try {
      const res = await client.send(command, args);
      s = {
        id,
        command,
        status: res.ok ? "ok" : res.error?.code === "PENDING_INTEGRATION" ? "pending_integration" : "failed",
        startedAt,
        durationMs: Math.round(performance.now() - t0),
        message: res.ok ? "ok" : (res.error?.message ?? "failed"),
        screenshot: null,
        data: res.data,
      };
    } catch (err) {
      s = { id, command, status: "failed", startedAt, durationMs: Math.round(performance.now() - t0), message: errorMessage(err), screenshot: null };
    }
    steps.push(s);
    return s;
  };

  if ((await step("ping", "ping")).status !== "ok") return steps;
  if ((await step("open", "open_capcut")).status !== "ok") return steps;

  // Poll (cheap, no screenshots) until CapCut reports a window.
  const deadline = Date.now() + opts.launchTimeoutMs;
  let ready = false;
  let polls = 0;
  const startedAt = isoNow();
  const t0 = performance.now();
  let last: CapCutStatus | undefined;
  while (Date.now() < deadline) {
    polls += 1;
    try {
      const res = await client.send("get_status");
      last = res.data as CapCutStatus | undefined;
      if (res.ok && last?.running && (last.windows?.length ?? 0) > 0) {
        ready = true;
        break;
      }
    } catch {
      // transient; keep polling until deadline
    }
    await sleep(opts.pollIntervalMs);
  }
  steps.push({
    id: "wait_ready",
    command: "get_status",
    status: ready ? "ok" : "failed",
    startedAt,
    durationMs: Math.round(performance.now() - t0),
    message: ready ? `CapCut ready after ${polls} poll(s)` : `CapCut did not show a window within ${opts.launchTimeoutMs}ms`,
    screenshot: null,
    data: last,
  });
  if (!ready) return steps;

  const shot = await step("screenshot", "screenshot", { path: screenshotAbs, target: "capcut" });
  if (shot.status === "ok") shot.screenshot = screenshotRel;
  return steps;
}

export class CapCutExecutorAgent implements StageAgent {
  readonly stage = "final" as const;
  readonly implementation = "hammerspoon";
  private readonly opts: ExecutorOptions;

  constructor(opts: Partial<ExecutorOptions> = {}) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  async run(ctx: AgentContext): Promise<AgentResult> {
    const up = ctx.upstream["agent-03"];
    if (!up) throw new AutomationError("Approved editing plan (agent-03) is missing");
    await readJson(path.join(up.dir, "editing-plan.json"), EditingPlanSchema); // must be valid before touching the desktop

    const startedAt = isoNow();
    const shotAbs = path.join(ctx.paths.screenshotsDir, `final-v${ctx.version}-capcut.png`);
    const steps = await runPocSteps(ctx.services.automation(), shotAbs, ctx.paths.rel(shotAbs), this.opts);
    const pocOk = steps.every((s) => s.status === "ok");
    for (const command of PENDING_CAPCUT_COMMANDS) {
      steps.push({ id: command, command, status: pocOk ? "pending_integration" : "skipped", startedAt: isoNow(), durationMs: 0, message: "not implemented yet", screenshot: null });
    }

    const report: ExecutionReport = {
      schemaVersion: SCHEMA_VERSION,
      projectId: ctx.project.id,
      version: ctx.version,
      editingPlanVersion: up.version,
      mode: "live",
      status: pocOk ? "partial" : "failed",
      startedAt,
      finishedAt: isoNow(),
      steps,
      outputs: { capcutProject: null, video: null },
      pendingIntegrations: [...PENDING_CAPCUT_COMMANDS],
      tokenUsage: { ...EMPTY_TOKEN_USAGE },
    };
    await writeValidatedJson(path.join(ctx.outputDir, "execution-report.json"), ExecutionReportSchema, report);
    const screenshots = steps.flatMap((s) => (s.screenshot ? [s.screenshot] : []));
    return {
      outputs: ["execution-report.json"],
      reviewFiles: screenshots,
      summary: `CapCut automation ${report.status}: ${steps.filter((s) => s.status === "ok").length} steps ok.`,
      tokenUsage: null,
    };
  }
}

export class StubExecutorAgent implements StageAgent {
  readonly stage = "final" as const;
  readonly implementation = "stub";

  async run(ctx: AgentContext): Promise<AgentResult> {
    const up = ctx.upstream["agent-03"];
    if (!up) throw new AutomationError("Approved editing plan (agent-03) is missing");
    const plan = await readJson(path.join(up.dir, "editing-plan.json"), EditingPlanSchema);
    const now = isoNow();
    await writeValidatedJson(path.join(ctx.outputDir, "execution-report.json"), ExecutionReportSchema, {
      schemaVersion: SCHEMA_VERSION,
      projectId: ctx.project.id,
      version: ctx.version,
      editingPlanVersion: up.version,
      mode: "stub",
      status: "simulated",
      startedAt: now,
      finishedAt: now,
      steps: [],
      outputs: { capcutProject: null, video: null },
      pendingIntegrations: [...PENDING_CAPCUT_COMMANDS],
      tokenUsage: { ...EMPTY_TOKEN_USAGE },
    });
    return {
      outputs: ["execution-report.json"],
      summary: `STUB: simulated render of ${plan.tracks.video.length} clips (${plan.totalDurationSec}s). No video produced.`,
      tokenUsage: null,
    };
  }
}
