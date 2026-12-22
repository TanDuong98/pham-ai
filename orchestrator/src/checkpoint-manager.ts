/**
 * Checkpoints: an append-only journal (checkpoints/history.jsonl) plus the
 * latest entry (checkpoints/latest.json). The journal is the audit trail of
 * every workflow event; recovery reads workflow-state.json + version metadata,
 * and uses the latest checkpoint to explain what was interrupted.
 */
import { readFile } from "node:fs/promises";
import type { StageId } from "../../shared/constants/index.ts";
import { appendJsonLine, pathExists, readJsonIfExists, writeJsonAtomic } from "../../shared/utils/fs-json.ts";
import type { ProjectPaths } from "../../shared/utils/paths.ts";
import { isoNow, systemClock, type Clock } from "../../shared/utils/time.ts";
import { SCHEMA_VERSION } from "../../schemas/common.schema.ts";
import { CheckpointSchema, type Checkpoint, type CheckpointEvent } from "../../schemas/checkpoint.schema.ts";

export class CheckpointManager {
  private readonly paths: ProjectPaths;
  private readonly clock: Clock;

  constructor(paths: ProjectPaths, clock: Clock = systemClock) {
    this.paths = paths;
    this.clock = clock;
  }

  async record(
    event: CheckpointEvent,
    opts: { stage: StageId | null; version: number | null; stateRevision: number; details?: Record<string, unknown> },
  ): Promise<Checkpoint> {
    const checkpoint = CheckpointSchema.parse({
      schemaVersion: SCHEMA_VERSION,
      projectId: this.paths.projectId,
      at: isoNow(this.clock),
      event,
      stage: opts.stage,
      version: opts.version,
      stateRevision: opts.stateRevision,
      ...(opts.details ? { details: opts.details } : {}),
    });
    await appendJsonLine(this.paths.checkpointHistoryFile, checkpoint);
    await writeJsonAtomic(this.paths.checkpointFile, checkpoint);
    return checkpoint;
  }

  async latest(): Promise<Checkpoint | null> {
    return readJsonIfExists(this.paths.checkpointFile, CheckpointSchema);
  }

  /** Full journal. Tolerates a torn final line from a crash mid-append. */
  async history(): Promise<Checkpoint[]> {
    if (!(await pathExists(this.paths.checkpointHistoryFile))) return [];
    const lines = (await readFile(this.paths.checkpointHistoryFile, "utf8")).split("\n").filter(Boolean);
    const out: Checkpoint[] = [];
    for (const line of lines) {
      try {
        const parsed = CheckpointSchema.safeParse(JSON.parse(line));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // torn line: ignore
      }
    }
    return out;
  }
}
