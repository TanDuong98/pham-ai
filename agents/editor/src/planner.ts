/**
 * Deterministic editing planner: storyboard + asset manifest + voice duration
 * → editing-plan.json. Pure function, no I/O, fully unit-tested.
 *
 * Rules:
 * - Timeline length follows the voice-over when known (scene durations are
 *   scaled proportionally), otherwise the storyboard total.
 * - Each scene is split across up to MAX_CLIPS_PER_SCENE of its assets
 *   (preferred media kind first), each at least MIN_CLIP_SEC long.
 * - Images get alternating Ken Burns motion; video clips play from 0.
 * - Hard cuts inside a scene, short crossfades between scenes.
 * - Subtitles: narration split into sentences, timed by character share.
 */
import { AgentError } from "../../../shared/errors/index.ts";
import type { Asset, AssetManifest } from "../../../schemas/asset-manifest.schema.ts";
import { SCHEMA_VERSION } from "../../../schemas/common.schema.ts";
import type { AudioClip, EditingPlan, Subtitle, Transition, VideoClip } from "../../../schemas/editing-plan.schema.ts";
import type { Project } from "../../../schemas/project.schema.ts";
import type { Scene, Storyboard } from "../../../schemas/storyboard.schema.ts";

export const MAX_CLIPS_PER_SCENE = 3;
export const MIN_CLIP_SEC = 2;
export const SCENE_CROSSFADE_SEC = 0.5;
export const MUSIC_VOLUME = 0.25;

export interface PlannerInput {
  project: Project;
  storyboard: Storyboard;
  storyboardVersion: number;
  manifest: AssetManifest;
  manifestVersion: number;
  voice: { path: string; durationSec: number | null };
  music: { path: string } | null;
}

const ms = (n: number): number => Math.round(n * 1000) / 1000;

function assetsForScene(scene: Scene, manifest: AssetManifest): Asset[] {
  const pref = scene.visualBrief.mediaPreference;
  const list = manifest.assets.filter((a) => a.sceneId === scene.id);
  return [...list].sort((a, b) => {
    const score = (x: Asset): number => (pref === "any" || x.kind === pref ? 0 : 1);
    return score(a) - score(b) || a.id.localeCompare(b.id);
  });
}

function splitSentences(text: string): string[] {
  const parts = text.match(/[^.!?…]+[.!?…]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  return parts.length > 0 ? parts : [text.trim()];
}

export function buildEditingPlan(input: PlannerInput): EditingPlan {
  const { project, storyboard, manifest } = input;
  const scenes = [...storyboard.scenes].sort((a, b) => a.order - b.order);
  const baseTotal = storyboard.totalDurationSec;
  const total = ms(input.voice.durationSec && input.voice.durationSec > 0 ? input.voice.durationSec : baseTotal);
  const scale = total / baseTotal;

  const video: VideoClip[] = [];
  const subtitles: Subtitle[] = [];
  const transitions: Transition[] = [];
  const notes: string[] = [];
  if (Math.abs(scale - 1) > 0.01) notes.push(`Scene durations scaled ×${scale.toFixed(3)} to match the voice-over (${total}s).`);

  let cursor = 0;
  let clipNo = 0;
  let subNo = 0;
  scenes.forEach((scene, sceneIndex) => {
    const isLast = sceneIndex === scenes.length - 1;
    const sceneStart = cursor;
    // Last scene absorbs rounding so the track ends exactly at `total`.
    const sceneDur = isLast ? ms(total - sceneStart) : ms(scene.durationSec * scale);
    const candidates = assetsForScene(scene, manifest);
    if (candidates.length === 0) throw new AgentError(`Scene ${scene.id} has no assets in the approved manifest`);

    const count = Math.max(1, Math.min(candidates.length, MAX_CLIPS_PER_SCENE, Math.floor(sceneDur / MIN_CLIP_SEC)));
    for (let i = 0; i < count; i++) {
      const asset = candidates[i]!;
      const start = ms(sceneStart + (sceneDur * i) / count);
      const end = i === count - 1 ? ms(sceneStart + sceneDur) : ms(sceneStart + (sceneDur * (i + 1)) / count);
      clipNo += 1;
      const clip: VideoClip = {
        id: `clip_${String(clipNo).padStart(3, "0")}`,
        sceneId: scene.id,
        assetId: asset.id,
        kind: asset.kind,
        source: asset.localPath,
        timelineStartSec: start,
        durationSec: ms(end - start),
        sourceInSec: 0,
        motion: asset.kind === "image" ? (clipNo % 2 === 1 ? "ken_burns_in" : "ken_burns_out") : "none",
      };
      if (asset.kind === "video" && asset.durationSec !== null && asset.durationSec < clip.durationSec) {
        notes.push(`${clip.id}: source video is ${asset.durationSec}s for a ${clip.durationSec}s slot (will freeze/loop).`);
      }
      const prev = video.at(-1);
      if (prev) {
        const between = prev.sceneId !== scene.id;
        transitions.push({
          id: `tr_${String(transitions.length + 1).padStart(3, "0")}`,
          fromClipId: prev.id,
          toClipId: clip.id,
          type: between ? "crossfade" : "cut",
          durationSec: between ? SCENE_CROSSFADE_SEC : 0,
        });
      }
      video.push(clip);
    }

    // Subtitles for this scene's narration.
    const sentences = splitSentences(scene.narration);
    const chars = sentences.reduce((acc, s) => acc + s.length, 0) || 1;
    let t = sceneStart;
    sentences.forEach((text, i) => {
      const end = i === sentences.length - 1 ? ms(sceneStart + sceneDur) : ms(t + (sceneDur * text.length) / chars);
      if (end - t >= 0.2) {
        subNo += 1;
        subtitles.push({ id: `sub_${String(subNo).padStart(3, "0")}`, sceneId: scene.id, startSec: ms(t), endSec: end, text });
      }
      t = end;
    });
    cursor = ms(sceneStart + sceneDur);
  });

  const audio: AudioClip[] = [
    {
      id: "audio_voice",
      role: "voice",
      source: input.voice.path,
      timelineStartSec: 0,
      durationSec: total,
      sourceInSec: 0,
      volume: 1,
      fadeInSec: 0,
      fadeOutSec: 0,
    },
  ];
  if (input.music) {
    audio.push({
      id: "audio_music",
      role: "music",
      source: input.music.path,
      timelineStartSec: 0,
      durationSec: total,
      sourceInSec: 0,
      volume: MUSIC_VOLUME,
      fadeInSec: Math.min(1, total / 4),
      fadeOutSec: Math.min(2, total / 4),
    });
  } else {
    notes.push("No background music file configured (project.json audio.backgroundMusicPath).");
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.id,
    inputs: {
      storyboardVersion: input.storyboardVersion,
      assetManifestVersion: input.manifestVersion,
      voiceAudio: input.voice.path,
      backgroundMusic: input.music?.path ?? null,
    },
    canvas: {
      width: project.requirements.resolution.width,
      height: project.requirements.resolution.height,
      fps: project.requirements.fps,
      aspectRatio: "9:16",
    },
    totalDurationSec: total,
    tracks: { video, audio, subtitles },
    transitions,
    notes,
  };
}
