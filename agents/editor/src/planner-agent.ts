/**
 * Agent 03 / stage "agent-03": TTS + Editing Planner.
 *
 * Voice audio is cached by the hash of (provider, language, approved
 * voice-script.txt): audio/voice-<hash>.wav. Revising the editing plan never
 * re-synthesizes speech. The plan itself is built deterministically (no tokens).
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AgentError } from "../../../shared/errors/index.ts";
import type { AgentContext, AgentResult, StageAgent } from "../../../shared/types/agent.ts";
import { isNonEmptyFile, readJson, readJsonIfExists, writeValidatedJson } from "../../../shared/utils/fs-json.ts";
import { sha256 } from "../../../shared/utils/hash.ts";
import { AssetManifestSchema } from "../../../schemas/asset-manifest.schema.ts";
import { EditingPlanSchema } from "../../../schemas/editing-plan.schema.ts";
import { StoryboardSchema } from "../../../schemas/storyboard.schema.ts";
import { readWavDuration } from "../../../services/tts/wav.ts";
import { buildEditingPlan } from "./planner.ts";

const VoiceMetaSchema = z.object({
  provider: z.string(),
  placeholder: z.boolean(),
  durationSec: z.number().positive(),
  voiceScriptVersion: z.number().int().positive(),
});

export interface VoiceAudio {
  path: string;
  durationSec: number | null;
  reused: boolean;
  placeholder: boolean;
}

export async function ensureVoiceAudio(ctx: AgentContext): Promise<VoiceAudio> {
  const up = ctx.upstream["agent-01"];
  if (!up) throw new AgentError("Approved script (agent-01) is missing");
  const text = await readFile(path.join(up.dir, "voice-script.txt"), "utf8");
  const tts = ctx.services.tts();
  const key = sha256(`${tts.name}\n${ctx.project.requirements.narrationLanguage}\n${text}`).slice(0, 16);
  const file = path.join(ctx.paths.audioDir, `voice-${key}.wav`);
  const metaFile = path.join(ctx.paths.audioDir, `voice-${key}.json`);

  const meta = await readJsonIfExists(metaFile, VoiceMetaSchema);
  if (meta && (await isNonEmptyFile(file))) {
    ctx.logger.info({ file: ctx.paths.rel(file) }, "reusing cached voice audio");
    return { path: ctx.paths.rel(file), durationSec: (await readWavDuration(file)) ?? meta.durationSec, reused: true, placeholder: meta.placeholder };
  }
  const result = await tts.synthesize(text, file, { language: ctx.project.requirements.narrationLanguage });
  await writeValidatedJson(metaFile, VoiceMetaSchema, {
    provider: result.provider,
    placeholder: result.placeholder,
    durationSec: result.durationSec,
    voiceScriptVersion: up.version,
  });
  return { path: ctx.paths.rel(file), durationSec: result.durationSec, reused: false, placeholder: result.placeholder };
}

export class EditingPlannerAgent implements StageAgent {
  readonly stage = "agent-03" as const;
  readonly implementation = "deterministic";

  async run(ctx: AgentContext): Promise<AgentResult> {
    const sb = ctx.upstream["agent-01"];
    const am = ctx.upstream["agent-02"];
    if (!sb || !am) throw new AgentError("Approved storyboard and asset manifest are required");
    const storyboard = await readJson(path.join(sb.dir, "storyboard.json"), StoryboardSchema);
    const manifest = await readJson(path.join(am.dir, "asset-manifest.json"), AssetManifestSchema);

    const voice = await ensureVoiceAudio(ctx);
    const musicPath = ctx.project.audio.backgroundMusicPath;
    if (musicPath && !(await isNonEmptyFile(ctx.paths.abs(musicPath)))) {
      throw new AgentError(`Background music not found: ${musicPath}`);
    }

    const plan = buildEditingPlan({
      project: ctx.project,
      storyboard,
      storyboardVersion: sb.version,
      manifest,
      manifestVersion: am.version,
      voice: { path: voice.path, durationSec: voice.durationSec },
      music: musicPath ? { path: musicPath } : null,
    });
    if (ctx.feedback) plan.notes.push(`Reviewer feedback for this version: ${ctx.feedback}`);
    await writeValidatedJson(path.join(ctx.outputDir, "editing-plan.json"), EditingPlanSchema, plan);

    const warnings: string[] = [];
    if (voice.placeholder) warnings.push("voice audio is a silent PLACEHOLDER (real TTS is a pending integration)");
    if (ctx.mode !== "initial") {
      warnings.push("the planner is deterministic: free-text feedback is recorded in plan.notes but not applied. Edit editing-plan.json directly during review, then approve.");
    }
    return {
      outputs: ["editing-plan.json"],
      reviewFiles: [voice.path],
      summary: `${plan.tracks.video.length} clips, ${plan.tracks.subtitles.length} subtitles, ${plan.totalDurationSec}s${voice.reused ? " (voice reused)" : ""}.`,
      warnings,
      tokenUsage: null,
    };
  }
}
