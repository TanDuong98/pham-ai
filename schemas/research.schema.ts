import { z } from "zod";
import { ProjectId, SchemaVersion, Seconds, StableId } from "./common.schema.ts";

export const ResearchSchema = z
  .object({
    schemaVersion: SchemaVersion,
    projectId: ProjectId,
    song: z.object({
      title: z.string().min(1),
      artist: z.string().min(1),
      year: z.number().int().nullable(),
      genre: z.string().nullable(),
      background: z.string().min(1),
    }),
    themes: z.array(z.string().min(1)).min(1),
    emotionalArc: z
      .array(z.object({ section: z.string().min(1), emotion: z.string().min(1), description: z.string().min(1) }))
      .min(1),
    /** Song sections selected for the video (timestamps in the original recording). */
    selectedSections: z
      .array(
        z.object({
          id: StableId,
          label: z.string().min(1),
          startSec: Seconds,
          endSec: Seconds,
          reason: z.string().min(1),
        }),
      )
      .min(1),
    /** Where facts came from. `confidence` flags claims that still need human checking. */
    sources: z.array(
      z.object({ title: z.string().min(1), url: z.string().nullable(), confidence: z.enum(["verified", "unverified"]) }),
    ),
    notes: z.string().nullable(),
  })
  .superRefine((r, ctx) => {
    r.selectedSections.forEach((s, i) => {
      if (s.endSec <= s.startSec) {
        ctx.addIssue({ code: "custom", path: ["selectedSections", i, "endSec"], message: "endSec must be > startSec" });
      }
    });
  });

export type Research = z.infer<typeof ResearchSchema>;
