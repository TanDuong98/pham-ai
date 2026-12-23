/**
 * Single place that knows the on-disk layout of a project. Everything stored
 * inside JSON documents is relative to the project directory (see `rel`), so a
 * project folder can be moved or zipped without breaking references.
 */
import path from "node:path";
import { FILES, STAGES, type StageId } from "../constants/index.ts";
import type { LockTarget } from "./lock.ts";

export class ProjectPaths {
  readonly projectId: string;
  readonly root: string;

  constructor(projectsDir: string, projectId: string) {
    this.projectId = projectId;
    this.root = path.resolve(projectsDir, projectId);
  }

  get projectFile(): string {
    return path.join(this.root, FILES.project);
  }
  get stateFile(): string {
    return path.join(this.root, FILES.workflowState);
  }
  /** The project lock (docs/LOCKING.md). */
  get lock(): LockTarget {
    return { dir: path.join(this.root, FILES.lockDir), legacyFile: path.join(this.root, FILES.legacyLock) };
  }
  get checkpointFile(): string {
    return path.join(this.root, FILES.checkpoint);
  }
  get checkpointHistoryFile(): string {
    return path.join(this.root, FILES.checkpointHistory);
  }
  get logsDir(): string {
    return path.join(this.root, "logs");
  }
  get logFile(): string {
    return path.join(this.root, FILES.workflowLog);
  }
  get audioDir(): string {
    return path.join(this.root, "audio");
  }

  stageDir(stage: StageId): string {
    return path.join(this.root, STAGES[stage].dir);
  }
  inputDir(stage: StageId): string {
    return path.join(this.stageDir(stage), "input");
  }
  inputFile(stage: StageId, version: number): string {
    return path.join(this.inputDir(stage), `v${version}.json`);
  }
  outputRoot(stage: StageId): string {
    return path.join(this.stageDir(stage), "output");
  }
  outputDir(stage: StageId, version: number): string {
    return path.join(this.outputRoot(stage), `v${version}`);
  }
  reviewDir(stage: StageId): string {
    return path.join(this.stageDir(stage), "review");
  }
  reviewFile(stage: StageId, version: number): string {
    return path.join(this.reviewDir(stage), `v${version}.review.json`);
  }
  versionsDir(stage: StageId): string {
    return path.join(this.stageDir(stage), "versions");
  }
  versionMetaFile(stage: StageId, version: number): string {
    return path.join(this.versionsDir(stage), `v${version}.meta.json`);
  }
  /** Shared, version-independent media store for Agent 02 (content is never deleted). */
  get assetsDir(): string {
    return path.join(this.stageDir("agent-02"), "assets");
  }
  /** Drop folder for user-provided media: agent-02/inbox/<sceneId>/<file>. */
  get assetInboxDir(): string {
    return path.join(this.stageDir("agent-02"), "inbox");
  }
  get capcutProjectDir(): string {
    return path.join(this.stageDir("agent-03"), "capcut-project");
  }
  get screenshotsDir(): string {
    return path.join(this.logsDir, "screenshots");
  }

  /** Project-relative POSIX path for storing in JSON. */
  rel(absolute: string): string {
    return path.relative(this.root, absolute).split(path.sep).join("/");
  }

  /** Resolve a project-relative path, refusing anything that escapes the project folder. */
  abs(relative: string): string {
    const resolved = path.resolve(this.root, relative);
    if (resolved !== this.root && !resolved.startsWith(this.root + path.sep)) {
      throw new Error(`Path escapes project directory: ${relative}`);
    }
    return resolved;
  }
}

/** Directory scaffold created for every new project. */
export function projectScaffold(paths: ProjectPaths): string[] {
  const dirs = [paths.logsDir, paths.audioDir, path.join(paths.root, "checkpoints")];
  for (const stage of Object.keys(STAGES) as StageId[]) {
    dirs.push(paths.inputDir(stage), paths.outputRoot(stage), paths.reviewDir(stage), paths.versionsDir(stage));
  }
  dirs.push(paths.assetsDir, paths.assetInboxDir, paths.capcutProjectDir, paths.screenshotsDir);
  return dirs;
}
