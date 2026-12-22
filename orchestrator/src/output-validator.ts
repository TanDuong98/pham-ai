/**
 * Deterministic validation of every stage output before it is offered for
 * review, and again when it is approved (the reviewer may have hand-edited
 * files). Errors block the stage; warnings are shown in the review file.
 */
import path from "node:path";
import { STAGES, type StageId } from "../../shared/constants/index.ts";
import { PhamCaError } from "../../shared/errors/index.ts";
import type { UpstreamOutput } from "../../shared/types/agent.ts";
import { isNonEmptyFile, pathExists, readJson } from "../../shared/utils/fs-json.ts";
import { sha256File } from "../../shared/utils/hash.ts";
import type { ProjectPaths } from "../../shared/utils/paths.ts";
import { AssetManifestSchema, type AssetManifest } from "../../schemas/asset-manifest.schema.ts";
import { EditingPlanSchema } from "../../schemas/editing-plan.schema.ts";
import { ExecutionReportSchema } from "../../schemas/execution-report.schema.ts";
import type { Project } from "../../schemas/project.schema.ts";
import { ResearchSchema } from "../../schemas/research.schema.ts";
import { StoryboardSchema, type Storyboard } from "../../schemas/storyboard.schema.ts";
import { readFile } from "node:fs/promises";
import { estimateNarrationSec } from "../../services/tts/tts-provider.ts";

export interface ValidationContext {
  paths: ProjectPaths;
  project: Project;
  stage: StageId;
  version: number;
  upstream: Partial<Record<StageId, UpstreamOutput>>;
}

export interface ValidationOutcome {
  errors: string[];
  warnings: string[];
}

/** Hard limit: storyboards outside target ±25% fail; outside target only warns. */
const HARD_DURATION_SLACK = 0.25;

async function load<T>(file: string, loader: (f: string) => Promise<T>, errors: string[]): Promise<T | null> {
  try {
    return await loader(file);
  } catch (err) {
    if (err instanceof PhamCaError && err.code === "VALIDATION_FAILED") {
      const issues = (err.details as { issues?: string[] } | undefined)?.issues ?? [];
      errors.push(`${path.basename(file)}: ${err.message}${issues.length ? `\n    - ${issues.join("\n    - ")}` : ""}`);
    } else {
      errors.push(`${path.basename(file)}: ${(err as Error).message}`);
    }
    return null;
  }
}

function upstreamFile(ctx: ValidationContext, stage: StageId, name: string): string | null {
  const up = ctx.upstream[stage];
  return up ? path.join(up.dir, name) : null;
}

async function validateAgent01(ctx: ValidationContext, dir: string, out: ValidationOutcome): Promise<void> {
  const research = await load(path.join(dir, "research.json"), (f) => readJson(f, ResearchSchema), out.errors);
  const storyboard = await load(path.join(dir, "storyboard.json"), (f) => readJson(f, StoryboardSchema), out.errors);
  if (research && research.projectId !== ctx.project.id) out.errors.push("research.json: projectId mismatch");
  if (research?.sources.some((s) => s.confidence === "unverified")) {
    out.warnings.push("research.json contains unverified claims – check them before approving");
  }
  if (!storyboard) return;
  if (storyboard.projectId !== ctx.project.id) out.errors.push("storyboard.json: projectId mismatch");

  const { minSec, maxSec } = ctx.project.requirements.targetDuration;
  const total = storyboard.totalDurationSec;
  if (total < minSec * (1 - HARD_DURATION_SLACK) || total > maxSec * (1 + HARD_DURATION_SLACK)) {
    out.errors.push(`storyboard total ${total}s is far outside the target ${minSec}-${maxSec}s`);
  } else if (total < minSec || total > maxSec) {
    out.warnings.push(`storyboard total ${total}s is outside the target ${minSec}-${maxSec}s`);
  }

  const voice = await readFile(path.join(dir, "voice-script.txt"), "utf8").catch(() => "");
  const estimate = estimateNarrationSec(voice);
  if (voice && Math.abs(estimate - total) / total > 0.35) {
    out.warnings.push(`narration reads in ~${estimate}s but the storyboard is ${total}s – pacing may be off`);
  }
}

async function loadApprovedStoryboard(ctx: ValidationContext, errors: string[]): Promise<Storyboard | null> {
  const file = upstreamFile(ctx, "agent-01", "storyboard.json");
  if (!file) {
    errors.push("approved agent-01 storyboard is not available");
    return null;
  }
  return load(file, (f) => readJson(f, StoryboardSchema), errors);
}

async function validateAgent02(ctx: ValidationContext, dir: string, out: ValidationOutcome): Promise<void> {
  const manifest = await load(path.join(dir, "asset-manifest.json"), (f) => readJson(f, AssetManifestSchema), out.errors);
  const storyboard = await loadApprovedStoryboard(ctx, out.errors);
  if (!manifest || !storyboard) return;
  if (manifest.projectId !== ctx.project.id) out.errors.push("asset-manifest.json: projectId mismatch");
  if (manifest.storyboardVersion !== ctx.upstream["agent-01"]?.version) {
    out.errors.push(`asset-manifest.json targets storyboard v${manifest.storyboardVersion}, approved is v${ctx.upstream["agent-01"]?.version}`);
  }
  const sceneIds = new Set(storyboard.scenes.map((s) => s.id));
  for (const asset of manifest.assets) {
    if (!sceneIds.has(asset.sceneId)) out.errors.push(`asset ${asset.id}: unknown scene ${asset.sceneId}`);
    const abs = ctx.paths.abs(asset.localPath);
    if (!(await isNonEmptyFile(abs))) {
      out.errors.push(`asset ${asset.id}: file missing ${asset.localPath}`);
      continue;
    }
    if ((await sha256File(abs)) !== asset.sha256) out.errors.push(`asset ${asset.id}: sha256 mismatch for ${asset.localPath}`);
    if (asset.license.attributionRequired && !asset.license.attribution) {
      out.errors.push(`asset ${asset.id}: license requires attribution but none is recorded`);
    }
  }
  const covered = new Set(manifest.assets.map((a) => a.sceneId));
  for (const scene of storyboard.scenes) {
    if (!covered.has(scene.id) && !manifest.unresolvedScenes.includes(scene.id)) {
      out.errors.push(`scene ${scene.id} has no asset and is not listed in unresolvedScenes`);
    }
  }
  if (manifest.unresolvedScenes.length > 0) {
    out.errors.push(
      `scenes without media: ${manifest.unresolvedScenes.join(", ")} – add files to agent-02/inbox/<sceneId>/ and run again`,
    );
  }
  const stubs = manifest.assets.filter((a) => a.provider === "stub").length;
  if (stubs > 0) out.warnings.push(`${stubs} placeholder (stub) assets – not usable for a real video`);
}

async function validateAgent03(ctx: ValidationContext, dir: string, out: ValidationOutcome): Promise<void> {
  const plan = await load(path.join(dir, "editing-plan.json"), (f) => readJson(f, EditingPlanSchema), out.errors);
  const storyboard = await loadApprovedStoryboard(ctx, out.errors);
  const manifestFile = upstreamFile(ctx, "agent-02", "asset-manifest.json");
  const manifest: AssetManifest | null = manifestFile
    ? await load(manifestFile, (f) => readJson(f, AssetManifestSchema), out.errors)
    : null;
  if (!plan || !storyboard || !manifest) return;

  if (plan.projectId !== ctx.project.id) out.errors.push("editing-plan.json: projectId mismatch");
  if (plan.inputs.storyboardVersion !== ctx.upstream["agent-01"]?.version) out.errors.push("editing plan uses a non-approved storyboard version");
  if (plan.inputs.assetManifestVersion !== ctx.upstream["agent-02"]?.version) out.errors.push("editing plan uses a non-approved asset manifest version");

  const assets = new Map(manifest.assets.map((a) => [a.id, a]));
  for (const clip of plan.tracks.video) {
    const asset = assets.get(clip.assetId);
    if (!asset) {
      out.errors.push(`clip ${clip.id}: asset ${clip.assetId} is not in the approved manifest`);
      continue;
    }
    if (asset.localPath !== clip.source) out.errors.push(`clip ${clip.id}: source does not match asset ${asset.id}`);
    if (asset.sceneId !== clip.sceneId) out.warnings.push(`clip ${clip.id}: uses an asset from ${asset.sceneId} in ${clip.sceneId}`);
    if (asset.durationSec !== null && clip.sourceInSec + clip.durationSec > asset.durationSec + 0.01) {
      out.warnings.push(`clip ${clip.id}: needs ${clip.durationSec}s but source has ${asset.durationSec}s (will freeze/loop)`);
    }
  }
  for (const rel of [plan.inputs.voiceAudio, ...(plan.inputs.backgroundMusic ? [plan.inputs.backgroundMusic] : []), ...plan.tracks.audio.map((a) => a.source)]) {
    if (!(await isNonEmptyFile(ctx.paths.abs(rel)))) out.errors.push(`audio file missing: ${rel}`);
  }
  const usedScenes = new Set(plan.tracks.video.map((c) => c.sceneId));
  for (const scene of storyboard.scenes) {
    if (!usedScenes.has(scene.id)) out.errors.push(`scene ${scene.id} has no video clip in the plan`);
  }
}

async function validateFinal(ctx: ValidationContext, dir: string, out: ValidationOutcome): Promise<void> {
  const report = await load(path.join(dir, "execution-report.json"), (f) => readJson(f, ExecutionReportSchema), out.errors);
  if (!report) return;
  if (report.editingPlanVersion !== ctx.upstream["agent-03"]?.version) out.errors.push("execution report is for a non-approved editing plan");
  switch (report.status) {
    case "completed":
      if (!report.outputs.video || !(await isNonEmptyFile(ctx.paths.abs(report.outputs.video)))) {
        out.errors.push(`final video missing: ${report.outputs.video ?? "(none)"}`);
      }
      if (report.outputs.capcutProject && !(await pathExists(ctx.paths.abs(report.outputs.capcutProject)))) {
        out.warnings.push(`CapCut project path not found: ${report.outputs.capcutProject}`);
      }
      break;
    case "simulated":
      out.warnings.push("stub mode: no CapCut automation ran and no video was rendered");
      break;
    case "partial":
    case "failed": {
      const pending = report.pendingIntegrations.length ? ` Pending integrations: ${report.pendingIntegrations.join(", ")}.` : "";
      const failed = report.steps.filter((s) => s.status === "failed").map((s) => `${s.command}: ${s.message}`);
      out.errors.push(`final video was not produced (status ${report.status}).${pending}${failed.length ? ` Failed: ${failed.join("; ")}` : ""}`);
      break;
    }
  }
}

export async function validateStageOutputs(ctx: ValidationContext): Promise<ValidationOutcome> {
  const out: ValidationOutcome = { errors: [], warnings: [] };
  const dir = ctx.paths.outputDir(ctx.stage, ctx.version);
  for (const name of STAGES[ctx.stage].requiredOutputs) {
    if (!(await isNonEmptyFile(path.join(dir, name)))) out.errors.push(`required output missing or empty: ${name}`);
  }
  if (out.errors.length > 0) return out;
  switch (ctx.stage) {
    case "agent-01":
      await validateAgent01(ctx, dir, out);
      break;
    case "agent-02":
      await validateAgent02(ctx, dir, out);
      break;
    case "agent-03":
      await validateAgent03(ctx, dir, out);
      break;
    case "final":
      await validateFinal(ctx, dir, out);
      break;
  }
  return out;
}
