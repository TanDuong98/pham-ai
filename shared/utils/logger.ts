/**
 * Structured logging with Pino. Each project gets an append-only JSON log at
 * logs/workflow.log (always at debug level); stderr shows LOG_LEVEL (default
 * warn) so CLI output stays readable.
 */
import { mkdirSync } from "node:fs";
import path from "node:path";
import pino, { type Logger } from "pino";

export type { Logger };

const stderrLevel = (): pino.LevelWithSilent => (process.env.LOG_LEVEL as pino.LevelWithSilent | undefined) ?? "warn";

export function createLogger(name = "phamca"): Logger {
  return pino({ name, level: stderrLevel() }, pino.destination({ dest: 2, sync: true }));
}

export function createProjectLogger(projectId: string, logFile: string): Logger {
  mkdirSync(path.dirname(logFile), { recursive: true });
  const streams: pino.StreamEntry[] = [
    { level: "debug", stream: pino.destination({ dest: logFile, sync: true, append: true }) },
  ];
  const level = stderrLevel();
  if (level !== "silent") streams.push({ level, stream: pino.destination({ dest: 2, sync: true }) });
  return pino({ name: "phamca", level: "debug", base: { projectId } }, pino.multistream(streams));
}

export const silentLogger: Logger = pino({ level: "silent" });
