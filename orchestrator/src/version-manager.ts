/**
 * Output versioning.
 *
 * - Every run gets a NEW directory agent-NN/output/vN. Existing version
 *   directories are never reused, overwritten or deleted.
 * - versions/vN.meta.json records mode, base version, status, token usage and
 *   a sha256 of every output file.
 * - On approval a version is `locked`. Before downstream stages consume it,
 *   `verifyIntegrity` re-hashes the files, so an approved output can never be
 *   changed silently.
 */
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import type { RunMode, StageId } from "../../shared/constants/index.ts";
import { ValidationError, InvalidTransitionError } from "../../shared/errors/index.ts";
import { listDirs, pathExists, readJson, readJsonIfExists, writeValidatedJson } from "../../shared/utils/fs-json.ts";
import { sha256File } from "../../shared/utils/hash.ts";
import type { ProjectPaths } from "../../shared/utils/paths.ts";
import { isoNow, systemClock, type Clock } from "../../shared/utils/time.ts";
import { stat } from "node:fs/promises";
import { EMPTY_TOKEN_USAGE, SCHEMA_VERSION, type TokenUsage } from "../../schemas/common.schema.ts";
import { VersionMetaSchema, type FileRecord, type VersionMeta } from "../../schemas/version.schema.ts";

export class VersionManager {
  private readonly paths: ProjectPaths;
  private readonly clock: Clock;

  constructor(paths: ProjectPaths, clock: Clock = systemClock) {
    this.paths = paths;
    this.clock = clock;
  }

  /** Highest version number present on disk (output dirs or metadata), 0 if none. */
  async highestOnDisk(stage: StageId): Promise<number> {
    const fromDirs = (await listDirs(this.paths.outputRoot(stage)))
      .map((d) => /^v(\d+)$/.exec(d)?.[1])
      .filter((n): n is string => n !== undefined)
      .map(Number);
    let fromMeta: number[] = [];
    if (await pathExists(this.paths.versionsDir(stage))) {
      fromMeta = (await readdir(this.paths.versionsDir(stage)))
        .map((f) => /^v(\d+)\.meta\.json$/.exec(f)?.[1])
        .filter((n): n is string => n !== undefined)
        .map(Number);
    }
    return Math.max(0, ...fromDirs, ...fromMeta);
  }

  /** Next free version: never collides with anything on disk, even if state was lost. */
  async allocate(stage: StageId, stateVersion: number): Promise<number> {
    return Math.max(stateVersion, await this.highestOnDisk(stage)) + 1;
  }

  async create(
    stage: StageId,
    version: number,
    opts: { mode: RunMode; previousVersion: number | null; implementation: string },
  ): Promise<{ outputDir: string; meta: VersionMeta }> {
    const outputDir = this.paths.outputDir(stage, version);
    if (await pathExists(outputDir)) {
      throw new InvalidTransitionError(`Refusing to reuse existing version directory ${this.paths.rel(outputDir)}`);
    }
    await mkdir(outputDir, { recursive: true });
    const meta = await this.writeMeta({
      schemaVersion: SCHEMA_VERSION,
      stage,
      version,
      mode: opts.mode,
      previousVersion: opts.previousVersion,
      status: "running",
      implementation: opts.implementation,
      startedAt: isoNow(this.clock),
      finishedAt: null,
      outputs: [],
      reviewerEdited: false,
      locked: false,
      tokenUsage: { ...EMPTY_TOKEN_USAGE },
      error: null,
    });
    return { outputDir, meta };
  }

  async getMeta(stage: StageId, version: number): Promise<VersionMeta> {
    return readJson(this.paths.versionMetaFile(stage, version), VersionMetaSchema);
  }

  async findMeta(stage: StageId, version: number): Promise<VersionMeta | null> {
    return readJsonIfExists(this.paths.versionMetaFile(stage, version), VersionMetaSchema);
  }

  async list(stage: StageId): Promise<VersionMeta[]> {
    const highest = await this.highestOnDisk(stage);
    const out: VersionMeta[] = [];
    for (let v = 1; v <= highest; v++) {
      const meta = await this.findMeta(stage, v);
      if (meta) out.push(meta);
    }
    return out;
  }

  /** Hash project-relative files. Missing files are reported together as a typed ValidationError. */
  async fileRecords(relPaths: string[]): Promise<FileRecord[]> {
    const records: FileRecord[] = [];
    const missing: string[] = [];
    for (const rel of relPaths) {
      const abs = this.paths.abs(rel);
      try {
        const s = await stat(abs);
        records.push({ path: rel, sha256: await sha256File(abs), bytes: s.size });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        missing.push(`${rel}: missing`);
      }
    }
    if (missing.length > 0) throw new ValidationError("Output files are missing", missing);
    return records;
  }

  async complete(stage: StageId, version: number, outputNames: string[], usage: TokenUsage | null): Promise<VersionMeta> {
    const meta = await this.getMeta(stage, version);
    const rels = outputNames.map((n) => this.paths.rel(path.join(this.paths.outputDir(stage, version), n)));
    return this.writeMeta({
      ...meta,
      status: "completed",
      finishedAt: isoNow(this.clock),
      outputs: await this.fileRecords(rels),
      tokenUsage: usage ?? meta.tokenUsage,
      error: null,
    });
  }

  async fail(stage: StageId, version: number, error: string, usage: TokenUsage | null): Promise<VersionMeta | null> {
    const meta = await this.findMeta(stage, version);
    if (!meta) return null;
    return this.writeMeta({ ...meta, status: "failed", finishedAt: isoNow(this.clock), error, tokenUsage: usage ?? meta.tokenUsage });
  }

  async abandon(stage: StageId, version: number, reason: string): Promise<VersionMeta | null> {
    const meta = await this.findMeta(stage, version);
    if (!meta) return null;
    return this.writeMeta({ ...meta, status: "abandoned", finishedAt: isoNow(this.clock), error: reason });
  }

  /**
   * Called after an APPROVE decision was recorded. `approved` is the exact set
   * of output bytes the reviewer approved (from the review file); the version
   * is locked only if the files on disk are still exactly those bytes.
   * Idempotent: locking an already-locked version just verifies it, so a
   * replayed approval after a crash is safe. Flags reviewer edits (files that
   * differ from what the agent produced).
   */
  async lock(stage: StageId, version: number, approved: FileRecord[]): Promise<VersionMeta> {
    const meta = await this.getMeta(stage, version);
    if (meta.status !== "completed") throw new InvalidTransitionError(`Cannot lock ${stage} v${version}: status is ${meta.status}`);
    const fresh = await this.fileRecords(meta.outputs.map((o) => o.path));
    const problems = diffRecords(approved, fresh);
    if (problems.length > 0) {
      throw new ValidationError(`${stage} v${version} no longer matches what was approved. Restore the files, or reject/revise.`, problems);
    }
    if (meta.locked) {
      const drift = diffRecords(meta.outputs, fresh);
      if (drift.length > 0) throw new ValidationError(`Locked version ${stage} v${version} was modified`, drift);
      return meta;
    }
    const edited = fresh.some((f, i) => f.sha256 !== meta.outputs[i]?.sha256);
    return this.writeMeta({ ...meta, outputs: fresh, reviewerEdited: meta.reviewerEdited || edited, locked: true });
  }

  /** Throw if any file of an approved (locked) version changed since approval. */
  async verifyIntegrity(stage: StageId, version: number): Promise<VersionMeta> {
    const meta = await this.getMeta(stage, version);
    if (!meta.locked) throw new ValidationError(`${stage} v${version} is not an approved (locked) version`);
    const problems: string[] = [];
    for (const rec of meta.outputs) {
      const abs = this.paths.abs(rec.path);
      if (!(await pathExists(abs))) {
        problems.push(`${rec.path}: missing`);
        continue;
      }
      if ((await sha256File(abs)) !== rec.sha256) problems.push(`${rec.path}: modified after approval`);
    }
    if (problems.length > 0) {
      throw new ValidationError(
        `Approved output ${stage} v${version} was changed after approval. Restore it, or reject/revise to create a new version.`,
        problems,
      );
    }
    return meta;
  }

  private async writeMeta(meta: VersionMeta): Promise<VersionMeta> {
    return writeValidatedJson(this.paths.versionMetaFile(meta.stage, meta.version), VersionMetaSchema, meta);
  }
}

/** Differences between an expected and an actual set of file records, as readable problems. */
export function diffRecords(expected: FileRecord[], actual: FileRecord[]): string[] {
  const problems: string[] = [];
  const got = new Map(actual.map((r) => [r.path, r]));
  for (const e of expected) {
    const a = got.get(e.path);
    if (!a) problems.push(`${e.path}: missing`);
    else if (a.sha256 !== e.sha256) problems.push(`${e.path}: content differs from the approved version`);
    got.delete(e.path);
  }
  for (const extra of got.keys()) problems.push(`${extra}: not part of the approved set`);
  return problems;
}
