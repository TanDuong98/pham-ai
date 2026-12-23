/**
 * Cross-process helpers for the lock tests: spawn real Node child processes
 * (tests/helpers/lock-child.ts) that hold, crash or race for a lock.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CHILD = fileURLToPath(new URL("./lock-child.ts", import.meta.url));

export interface Holder {
  pid: number;
  child: ChildProcess;
  /** SIGKILL the holder (simulated crash) and wait until it is gone. */
  crash(): Promise<void>;
  /** Ask the holder to release normally; resolves with its last output line. */
  release(): Promise<string>;
}

function waitForLine(child: ChildProcess, match: (line: string) => boolean, timeoutMs = 15_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`timeout waiting for child output; stdout=${buf} stderr=${err}`)), timeoutMs);
    child.stderr?.on("data", (d: Buffer) => (err += d.toString()));
    child.stdout?.on("data", (d: Buffer) => {
      buf += d.toString();
      for (const line of buf.split("\n")) {
        if (match(line)) {
          clearTimeout(timer);
          resolve(line);
          return;
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const line = buf.split("\n").find(match);
      if (line) resolve(line);
      else reject(new Error(`child exited (${code}) before expected output; stdout=${buf} stderr=${err}`));
    });
  });
}

function exited(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

/** Spawn a child that acquires `target` and holds it until told otherwise. */
export async function spawnHolder(target: string): Promise<Holder> {
  const child = spawn(process.execPath, [CHILD, "hold", target], { stdio: ["pipe", "pipe", "pipe"] });
  await waitForLine(child, (l) => l === "READY");
  return {
    pid: child.pid!,
    child,
    async crash() {
      child.kill("SIGKILL");
      await exited(child);
    },
    async release() {
      const line = waitForLine(child, (l) => l.startsWith("RELEASED") || l.startsWith("RELEASE_FAILED"));
      child.stdin!.write("release\n");
      const res = await line;
      await exited(child);
      return res;
    },
  };
}

/** Spawn a child that acquires and immediately crashes, leaving a stale lock behind. */
export async function seedStaleLockFromCrashedProcess(target: string): Promise<number> {
  const holder = await spawnHolder(target);
  await holder.crash();
  return holder.pid;
}

export interface RaceResult {
  acquired: boolean;
  overlap: boolean;
  maxHolders: number;
  attempts: number;
  error: string | null;
}

/** Start `processes` racers that all try to acquire `target` at the same moment. */
export async function race(target: string, processes: number, opts: { holdMs?: number; deadlineMs?: number } = {}): Promise<RaceResult[]> {
  const holdersDir = await mkdtemp(path.join(os.tmpdir(), "phamca-holders-"));
  const startAt = Date.now() + 1500; // time for every child to boot and import the lock module
  const deadline = startAt + (opts.deadlineMs ?? 15_000);
  const runs = Array.from({ length: processes }, () => {
    const child = spawn(process.execPath, [CHILD, "race", target, holdersDir, String(startAt), String(deadline), String(opts.holdMs ?? 5)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    return waitForLine(child, (l) => l.startsWith("{")).then((l) => JSON.parse(l) as RaceResult);
  });
  return Promise.all(runs);
}
