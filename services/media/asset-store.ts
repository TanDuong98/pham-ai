/**
 * Content-addressed asset store under agent-02/assets/<sceneId>/. Files are
 * named by hash prefix, so re-ingesting the same media is a no-op and assets
 * referenced by earlier manifest versions are never overwritten or deleted.
 */
import { copyFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { ensureDir, pathExists, writeFileAtomic } from "../../shared/utils/fs-json.ts";
import { sha256 } from "../../shared/utils/hash.ts";
import { inspectMedia, type MediaInfo } from "./media-inspector.ts";

export interface StoredAsset {
  absolutePath: string;
  info: MediaInfo;
  /** True when an identical file was already in the store. */
  reused: boolean;
}

function storedName(hash: string, originalName: string): string {
  const ext = path.extname(originalName).toLowerCase();
  return `${hash.slice(0, 16)}${ext}`;
}

export async function storeFile(assetsDir: string, sceneId: string, sourceFile: string): Promise<StoredAsset> {
  const info = await inspectMedia(sourceFile);
  const dir = path.join(assetsDir, sceneId);
  await ensureDir(dir);
  const target = path.join(dir, storedName(info.sha256, sourceFile));
  if (await pathExists(target)) return { absolutePath: target, info, reused: true };
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    await copyFile(sourceFile, tmp);
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return { absolutePath: target, info, reused: false };
}

export async function storeBuffer(assetsDir: string, sceneId: string, data: Buffer, ext: string): Promise<StoredAsset> {
  const hash = sha256(data);
  const target = path.join(assetsDir, sceneId, storedName(hash, `x${ext}`));
  const existed = await pathExists(target);
  if (!existed) await writeFileAtomic(target, data);
  return { absolutePath: target, info: await inspectMedia(target), reused: existed };
}
