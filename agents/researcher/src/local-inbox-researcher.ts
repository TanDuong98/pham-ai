/**
 * Agent 02 – Visual Researcher (live, deterministic).
 *
 * Remote stock search (Pexels / Pixabay) is a PENDING integration, so the
 * live researcher works from a local inbox:
 *
 *   agent-02/inbox/<sceneId>/<any supported media file>
 *   agent-02/inbox/<sceneId>/<file>.source.json   (optional provenance sidecar)
 *
 * It validates each file (magic bytes, metadata), copies it into the
 * content-addressed asset store agent-02/assets/<sceneId>/, records source and
 * license info, and writes asset-manifest.json plus search-brief.md (what to
 * look for, per scene). Scenes without media are listed in unresolvedScenes,
 * which blocks approval until they are filled. No tokens are used.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AgentError } from "../../../shared/errors/index.ts";
import type { AgentContext, AgentResult, StageAgent } from "../../../shared/types/agent.ts";
import { pathExists, readJson, writeFileAtomic, writeValidatedJson } from "../../../shared/utils/fs-json.ts";
import { isoNow } from "../../../shared/utils/time.ts";
import { AssetManifestSchema, LicenseSchema, MediaProviderSchema, type Asset } from "../../../schemas/asset-manifest.schema.ts";
import { SCHEMA_VERSION } from "../../../schemas/common.schema.ts";
import { StoryboardSchema, type Storyboard } from "../../../schemas/storyboard.schema.ts";
import { storeFile } from "../../../services/media/asset-store.ts";
import { isSupportedMedia } from "../../../services/media/media-inspector.ts";

const SourceSidecarSchema = z.object({
  provider: MediaProviderSchema.default("local"),
  sourceUrl: z.string().nullable().default(null),
  pageUrl: z.string().nullable().default(null),
  author: z.string().nullable().default(null),
  license: LicenseSchema.default({ name: "User-provided", url: null, attributionRequired: false, attribution: null }),
});

export async function loadApprovedStoryboard(ctx: AgentContext): Promise<{ storyboard: Storyboard; version: number }> {
  const up = ctx.upstream["agent-01"];
  if (!up) throw new AgentError("Approved storyboard (agent-01) is missing");
  return { storyboard: await readJson(path.join(up.dir, "storyboard.json"), StoryboardSchema), version: up.version };
}

export function searchBrief(storyboard: Storyboard, unresolved: string[]): string {
  const lines = [`# Visual search brief – ${storyboard.title}`, "", "Drop media files into `agent-02/inbox/<sceneId>/`, then run the stage again.", ""];
  for (const s of storyboard.scenes) {
    const flag = unresolved.includes(s.id) ? " ⚠️ needs media" : "";
    lines.push(
      `## ${s.id} (${s.durationSec}s, ${s.visualBrief.mediaPreference})${flag}`,
      `- Brief: ${s.visualBrief.description}`,
      `- Mood: ${s.visualBrief.mood}`,
      `- Search: ${s.visualBrief.keywords.map((k) => `\`${k}\``).join(", ")}`,
      "",
    );
  }
  return lines.join("\n");
}

export class LocalInboxResearcherAgent implements StageAgent {
  readonly stage = "agent-02" as const;
  readonly implementation = "local-inbox";

  async run(ctx: AgentContext): Promise<AgentResult> {
    const remote = ctx.services.mediaSearch();
    if (remote) await remote.search({ keywords: [], kind: "any", orientation: "portrait", limit: 1 }); // throws PendingIntegrationError

    const { storyboard, version: storyboardVersion } = await loadApprovedStoryboard(ctx);
    const assets: Asset[] = [];
    const unresolved: string[] = [];
    const warnings: string[] = [];

    for (const scene of storyboard.scenes) {
      const dir = path.join(ctx.paths.assetInboxDir, scene.id);
      const files = (await pathExists(dir)) ? (await readdir(dir)).filter((f) => !f.startsWith(".") && isSupportedMedia(f)).sort() : [];
      let n = 0;
      for (const file of files) {
        const src = path.join(dir, file);
        let stored;
        try {
          stored = await storeFile(ctx.paths.assetsDir, scene.id, src);
        } catch (err) {
          warnings.push(`${scene.id}/${file}: skipped (${(err as Error).message})`);
          continue;
        }
        const sidecarFile = `${src}.source.json`;
        const sidecar = SourceSidecarSchema.parse(
          (await pathExists(sidecarFile)) ? JSON.parse(await readFile(sidecarFile, "utf8")) : {},
        );
        n += 1;
        assets.push({
          id: `asset_${scene.id}_${String(n).padStart(2, "0")}`,
          sceneId: scene.id,
          kind: stored.info.kind,
          provider: sidecar.provider,
          sourceUrl: sidecar.sourceUrl,
          pageUrl: sidecar.pageUrl,
          author: sidecar.author,
          license: sidecar.license,
          localPath: ctx.paths.rel(stored.absolutePath),
          mimeType: stored.info.mimeType,
          bytes: stored.info.bytes,
          sha256: stored.info.sha256,
          width: stored.info.width,
          height: stored.info.height,
          durationSec: stored.info.durationSec,
          downloadedAt: isoNow(),
        });
      }
      if (n === 0) unresolved.push(scene.id);
    }

    if (assets.length === 0) {
      await writeFileAtomic(path.join(ctx.outputDir, "search-brief.md"), searchBrief(storyboard, unresolved));
      throw new AgentError(
        `No media found in ${ctx.paths.rel(ctx.paths.assetInboxDir)}/<sceneId>/. See ${ctx.paths.rel(path.join(ctx.outputDir, "search-brief.md"))} for what each scene needs.`,
      );
    }

    await writeValidatedJson(path.join(ctx.outputDir, "asset-manifest.json"), AssetManifestSchema, {
      schemaVersion: SCHEMA_VERSION,
      projectId: ctx.project.id,
      storyboardVersion,
      assets,
      unresolvedScenes: unresolved,
    });
    await writeFileAtomic(path.join(ctx.outputDir, "search-brief.md"), searchBrief(storyboard, unresolved));
    if (ctx.feedback) warnings.push(`Reviewer feedback (apply by changing inbox files): ${ctx.feedback}`);
    return {
      outputs: ["asset-manifest.json", "search-brief.md"],
      reviewFiles: [ctx.paths.rel(ctx.paths.assetsDir)],
      summary: `${assets.length} assets for ${storyboard.scenes.length - unresolved.length}/${storyboard.scenes.length} scenes.`,
      warnings,
      tokenUsage: null,
    };
  }
}
