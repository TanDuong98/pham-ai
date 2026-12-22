/**
 * The shape Claude returns (structured output). Deliberately simpler than the
 * on-disk contracts: IDs, ordering, totals and voice-script.txt are derived
 * deterministically in code, which saves output tokens and removes a whole
 * class of model mistakes (duplicate IDs, wrong sums).
 */
import { z } from "zod/v4";

export const WriterDraftSchema = z.object({
  title: z.string().describe("Video title in the narration language"),
  research: z.object({
    background: z.string(),
    year: z.number().int().nullable(),
    genre: z.string().nullable(),
    themes: z.array(z.string()),
    emotionalArc: z.array(z.object({ section: z.string(), emotion: z.string(), description: z.string() })),
    selectedSections: z.array(
      z.object({
        id: z.string().describe("lowercase snake_case, e.g. chorus_1"),
        label: z.string(),
        startSec: z.number(),
        endSec: z.number(),
        reason: z.string(),
      }),
    ),
    sources: z.array(z.object({ title: z.string(), url: z.string().nullable(), confidence: z.enum(["verified", "unverified"]) })),
    notes: z.string().nullable(),
  }),
  scriptMarkdown: z.string().describe("Full narration script in Markdown with scene headings"),
  scenes: z.array(
    z.object({
      durationSec: z.number(),
      narration: z.string(),
      emotion: z.string(),
      songSectionId: z.string().nullable(),
      visualDescription: z.string(),
      keywords: z.array(z.string()),
      mood: z.string(),
      mediaPreference: z.enum(["video", "image", "any"]),
      onScreenText: z.string().nullable(),
    }),
  ),
});

export type WriterDraft = z.infer<typeof WriterDraftSchema>;
