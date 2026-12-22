/**
 * Deterministic offline writer (PHAMCA_MODE=stub). Produces a valid,
 * clearly-labelled placeholder script so the whole workflow can be exercised
 * without tokens. Feedback is echoed into the output so revisions are visible.
 */
import type { AgentContext, AgentResult, StageAgent } from "../../../shared/types/agent.ts";
import type { WriterDraft } from "./draft-schema.ts";
import { WRITER_OUTPUTS, writeWriterOutputs } from "./write-outputs.ts";

export function stubDraft(ctx: Pick<AgentContext, "project" | "version" | "feedback" | "mode">): WriterDraft {
  const { song, requirements } = ctx.project;
  const sceneCount = 6;
  const target = (requirements.targetDuration.minSec + requirements.targetDuration.maxSec) / 2;
  const per = Math.round((target / sceneCount) * 100) / 100;
  const feedbackNote = ctx.feedback ? ` (đã sửa theo góp ý: ${ctx.feedback})` : "";
  const scenes = Array.from({ length: sceneCount }, (_, i) => ({
    durationSec: per,
    narration: `[STUB v${ctx.version}] Cảnh ${i + 1}: câu chuyện về bài hát ${song.title} của ${song.artist}${i === 0 ? feedbackNote : ""}. ${"Lời dẫn mẫu để kiểm tra nhịp đọc. ".repeat(6).trim()}`,
    emotion: ["tò mò", "hoài niệm", "xúc động", "lắng đọng", "hy vọng", "bình yên"][i] ?? "bình yên",
    songSectionId: i % 2 === 1 ? "chorus_1" : null,
    visualDescription: `Placeholder visual for scene ${i + 1}`,
    keywords: ["city night rain", "old street"],
    mood: "nostalgic",
    mediaPreference: "any" as const,
    onScreenText: i === 0 ? song.title : null,
  }));
  return {
    title: `[STUB] ${song.title} – ${song.artist}`,
    research: {
      background: "Stub research. Replace with the Claude writer (PHAMCA_MODE=live).",
      year: song.year ?? null,
      genre: null,
      themes: ["placeholder"],
      emotionalArc: [{ section: "intro", emotion: "curious", description: "placeholder arc" }],
      selectedSections: [{ id: "chorus_1", label: "Chorus 1", startSec: 60, endSec: 85, reason: "placeholder" }],
      sources: [{ title: "stub", url: null, confidence: "unverified" }],
      notes: null,
    },
    scriptMarkdown: [`# ${song.title} – ${song.artist} (stub v${ctx.version}, ${ctx.mode})`, ...scenes.map((s, i) => `## Cảnh ${i + 1}\n\n${s.narration}`)].join("\n\n"),
    scenes,
  };
}

export class StubWriterAgent implements StageAgent {
  readonly stage = "agent-01" as const;
  readonly implementation = "stub";

  async run(ctx: AgentContext): Promise<AgentResult> {
    const storyboard = await writeWriterOutputs(ctx.outputDir, ctx.project, stubDraft(ctx));
    return {
      outputs: [...WRITER_OUTPUTS],
      summary: `STUB storyboard: ${storyboard.scenes.length} scenes, ${storyboard.totalDurationSec}s.`,
      tokenUsage: null,
    };
  }
}
