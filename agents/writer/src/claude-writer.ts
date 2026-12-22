/**
 * Agent 01 – Claude-backed Script Writer.
 *
 * Token budget per run: ONE structured-output request. Context is limited to
 * what the task needs: song info, requirements, user notes/lyric excerpt and,
 * for revisions, the previous storyboard + script + feedback. The stable
 * system prompt is cached across runs.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentContext, AgentResult, StageAgent } from "../../../shared/types/agent.ts";
import { pathExists } from "../../../shared/utils/fs-json.ts";
import { WriterDraftSchema } from "./draft-schema.ts";
import { WRITER_OUTPUTS, writeWriterOutputs } from "./write-outputs.ts";

const SYSTEM_PROMPT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../system-prompt.md");
/** Cap on user-supplied lyric/notes text sent to the model. */
const MAX_LYRICS_CHARS = 6_000;

async function readIfExists(file: string): Promise<string | null> {
  return (await pathExists(file)) ? readFile(file, "utf8") : null;
}

export async function buildWriterPrompt(ctx: AgentContext): Promise<string> {
  const { project } = ctx;
  const parts: string[] = [];
  parts.push("## Project", JSON.stringify({ id: project.id, song: { ...project.song, lyricsPath: undefined }, requirements: project.requirements }, null, 1));

  if (project.song.lyricsPath) {
    const lyrics = await readIfExists(ctx.paths.abs(project.song.lyricsPath));
    if (lyrics) parts.push("## Lyrics / excerpts supplied by the user (reference only, do not reproduce)", lyrics.slice(0, MAX_LYRICS_CHARS));
  }

  if (ctx.mode !== "initial" && ctx.previous) {
    const prevStoryboard = await readIfExists(path.join(ctx.previous.dir, "storyboard.json"));
    parts.push(`## Task: ${ctx.mode.toUpperCase()} version ${ctx.previous.version}`);
    parts.push("### Reviewer feedback", ctx.feedback ?? "(none)");
    if (prevStoryboard) parts.push("### Previous storyboard.json", prevStoryboard);
    if (ctx.mode === "revise") {
      const prevResearch = await readIfExists(path.join(ctx.previous.dir, "research.json"));
      const prevScript = await readIfExists(path.join(ctx.previous.dir, "script.md"));
      if (prevResearch) parts.push("### Previous research.json", prevResearch);
      if (prevScript) parts.push("### Previous script.md", prevScript);
      parts.push("Apply ONLY the requested changes; keep everything else identical.");
    }
  } else {
    parts.push("## Task", "Research the song, choose song sections, and write the script and storyboard.");
  }
  const { minSec, maxSec } = project.requirements.targetDuration;
  parts.push(`Total duration MUST be between ${minSec} and ${maxSec} seconds.`);
  return parts.join("\n\n");
}

export class ClaudeWriterAgent implements StageAgent {
  readonly stage = "agent-01" as const;
  readonly implementation = "claude";

  async run(ctx: AgentContext): Promise<AgentResult> {
    const system = await readFile(SYSTEM_PROMPT_FILE, "utf8");
    const user = await buildWriterPrompt(ctx);
    const response = await ctx.services.ai().generateStructured({ system, user, schema: WriterDraftSchema, maxTokens: 16_000 });
    ctx.logger.info({ usage: response.usage, model: response.model }, "writer draft received");
    const storyboard = await writeWriterOutputs(ctx.outputDir, ctx.project, response.data);
    return {
      outputs: [...WRITER_OUTPUTS],
      summary: `${storyboard.title}: ${storyboard.scenes.length} scenes, ${storyboard.totalDurationSec}s (${ctx.mode}).`,
      tokenUsage: response.usage,
    };
  }
}
