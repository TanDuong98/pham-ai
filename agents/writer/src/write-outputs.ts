/**
 * Deterministic conversion WriterDraft → contract files:
 *   research.json, script.md, storyboard.json, voice-script.txt
 */
import path from "node:path";
import { writeFileAtomic, writeValidatedJson } from "../../../shared/utils/fs-json.ts";
import { SCHEMA_VERSION } from "../../../schemas/common.schema.ts";
import type { Project } from "../../../schemas/project.schema.ts";
import { ResearchSchema } from "../../../schemas/research.schema.ts";
import { StoryboardSchema, type Storyboard } from "../../../schemas/storyboard.schema.ts";
import type { WriterDraft } from "./draft-schema.ts";

export const WRITER_OUTPUTS = ["research.json", "script.md", "storyboard.json", "voice-script.txt"] as const;

const round2 = (n: number): number => Math.round(n * 100) / 100;

function snake(id: string): string {
  const s = id.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  return /^[a-z]/.test(s) ? s : `s_${s || "section"}`;
}

export function draftToStoryboard(project: Project, draft: WriterDraft): Storyboard {
  const sections = new Map(draft.research.selectedSections.map((s) => [snake(s.id), s]));
  const scenes = draft.scenes.map((s, i) => {
    const sectionId = s.songSectionId ? snake(s.songSectionId) : null;
    const section = sectionId ? sections.get(sectionId) : undefined;
    return {
      id: `scene_${String(i + 1).padStart(2, "0")}`,
      order: i + 1,
      durationSec: round2(s.durationSec),
      narration: s.narration.trim(),
      emotion: s.emotion,
      songSection: section && sectionId ? { sectionId, startSec: section.startSec, endSec: section.endSec } : null,
      visualBrief: {
        description: s.visualDescription,
        keywords: s.keywords.slice(0, 8),
        mood: s.mood,
        mediaPreference: s.mediaPreference,
      },
      onScreenText: s.onScreenText,
    };
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.id,
    title: draft.title,
    totalDurationSec: round2(scenes.reduce((acc, s) => acc + s.durationSec, 0)),
    aspectRatio: "9:16",
    scenes,
  };
}

export function voiceScript(storyboard: Storyboard): string {
  return `${storyboard.scenes.map((s) => s.narration).join("\n\n")}\n`;
}

export async function writeWriterOutputs(outputDir: string, project: Project, draft: WriterDraft): Promise<Storyboard> {
  const storyboard = draftToStoryboard(project, draft);
  await writeValidatedJson(path.join(outputDir, "research.json"), ResearchSchema, {
    schemaVersion: SCHEMA_VERSION,
    projectId: project.id,
    song: {
      title: project.song.title,
      artist: project.song.artist,
      year: draft.research.year ?? project.song.year ?? null,
      genre: draft.research.genre,
      background: draft.research.background,
    },
    themes: draft.research.themes,
    emotionalArc: draft.research.emotionalArc,
    selectedSections: draft.research.selectedSections.map((s) => ({ ...s, id: snake(s.id) })),
    sources: draft.research.sources,
    notes: draft.research.notes,
  });
  await writeValidatedJson(path.join(outputDir, "storyboard.json"), StoryboardSchema, storyboard);
  await writeFileAtomic(path.join(outputDir, "script.md"), draft.scriptMarkdown.trimEnd() + "\n");
  await writeFileAtomic(path.join(outputDir, "voice-script.txt"), voiceScript(storyboard));
  return storyboard;
}
