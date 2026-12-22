/**
 * Offline researcher (PHAMCA_MODE=stub): one generated placeholder PNG per
 * scene, recorded with provider "stub". Validators flag these as unusable for
 * a real video, but the workflow can be exercised end to end.
 */
import path from "node:path";
import { deflateSync } from "node:zlib";
import type { AgentContext, AgentResult, StageAgent } from "../../../shared/types/agent.ts";
import { writeFileAtomic, writeValidatedJson } from "../../../shared/utils/fs-json.ts";
import { isoNow } from "../../../shared/utils/time.ts";
import { AssetManifestSchema, type Asset } from "../../../schemas/asset-manifest.schema.ts";
import { SCHEMA_VERSION } from "../../../schemas/common.schema.ts";
import { storeBuffer } from "../../../services/media/asset-store.ts";
import { loadApprovedStoryboard, searchBrief } from "./local-inbox-researcher.ts";

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Solid-colour 9:16 PNG (small: 90x160), colour derived from the scene index. */
export function placeholderPng(index: number, width = 90, height = 160): Buffer {
  const rgb = [(50 + index * 37) % 256, (90 + index * 53) % 256, (130 + index * 71) % 256];
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, () => rgb).flat())]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export class StubResearcherAgent implements StageAgent {
  readonly stage = "agent-02" as const;
  readonly implementation = "stub";

  async run(ctx: AgentContext): Promise<AgentResult> {
    const { storyboard, version } = await loadApprovedStoryboard(ctx);
    const assets: Asset[] = [];
    for (const [i, scene] of storyboard.scenes.entries()) {
      const stored = await storeBuffer(ctx.paths.assetsDir, scene.id, placeholderPng(i), ".png");
      assets.push({
        id: `asset_${scene.id}_01`,
        sceneId: scene.id,
        kind: "image",
        provider: "stub",
        sourceUrl: null,
        pageUrl: null,
        author: null,
        license: { name: "Placeholder (stub mode)", url: null, attributionRequired: false, attribution: null },
        localPath: ctx.paths.rel(stored.absolutePath),
        mimeType: stored.info.mimeType,
        bytes: stored.info.bytes,
        sha256: stored.info.sha256,
        width: stored.info.width,
        height: stored.info.height,
        durationSec: null,
        downloadedAt: isoNow(),
      });
    }
    await writeValidatedJson(path.join(ctx.outputDir, "asset-manifest.json"), AssetManifestSchema, {
      schemaVersion: SCHEMA_VERSION,
      projectId: ctx.project.id,
      storyboardVersion: version,
      assets,
      unresolvedScenes: [],
    });
    await writeFileAtomic(path.join(ctx.outputDir, "search-brief.md"), searchBrief(storyboard, []));
    return {
      outputs: ["asset-manifest.json", "search-brief.md"],
      reviewFiles: [ctx.paths.rel(ctx.paths.assetsDir)],
      summary: `STUB: ${assets.length} placeholder images.`,
      tokenUsage: null,
    };
  }
}
