import { z } from "zod";
import {
  checkUnique,
  IsoDateTime,
  PositiveSeconds,
  ProjectId,
  RelativePath,
  SceneId,
  SchemaVersion,
  StableId,
} from "./common.schema.ts";

export const MEDIA_PROVIDERS = ["pexels", "pixabay", "local", "stub"] as const;
export const MediaProviderSchema = z.enum(MEDIA_PROVIDERS);

export const LicenseSchema = z.object({
  name: z.string().min(1),
  url: z.string().nullable(),
  attributionRequired: z.boolean(),
  /** Attribution line to credit in the video description when required. */
  attribution: z.string().nullable(),
});

export const AssetSchema = z
  .object({
    id: StableId,
    sceneId: SceneId,
    kind: z.enum(["video", "image"]),
    provider: MediaProviderSchema,
    /** Direct media URL (null for local files). */
    sourceUrl: z.string().nullable(),
    /** Human-facing page on the provider site (null for local files). */
    pageUrl: z.string().nullable(),
    author: z.string().nullable(),
    license: LicenseSchema,
    /** Project-relative path to the downloaded file. */
    localPath: RelativePath,
    mimeType: z.string().min(3),
    bytes: z.number().int().positive(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    width: z.number().int().positive().nullable(),
    height: z.number().int().positive().nullable(),
    durationSec: PositiveSeconds.nullable(),
    downloadedAt: IsoDateTime,
  })
  .refine((a) => a.provider === "local" || a.provider === "stub" || a.sourceUrl !== null, {
    message: "remote assets must record sourceUrl",
    path: ["sourceUrl"],
  });

export const AssetManifestSchema = z
  .object({
    schemaVersion: SchemaVersion,
    projectId: ProjectId,
    storyboardVersion: z.number().int().positive(),
    assets: z.array(AssetSchema).min(1),
    /** Scenes for which no suitable media was found (must be empty to pass review cleanly). */
    unresolvedScenes: z.array(SceneId),
  })
  .superRefine((m, ctx) => {
    checkUnique(m.assets, (a) => a.id, ctx, ["assets"], "asset id");
  });

export type Asset = z.infer<typeof AssetSchema>;
export type AssetManifest = z.infer<typeof AssetManifestSchema>;
export type MediaProvider = z.infer<typeof MediaProviderSchema>;
