/**
 * Per-project exclusive lock (lock file created with O_EXCL). Prevents two
 * orchestrator processes from mutating the same project concurrently. A lock
 * whose owning PID no longer exists is treated as stale and taken over.
 */
import { open, readFile, rm } from "node:fs/promises";
import { ProjectLockedError } from "../errors/index.ts";

interface LockInfo {
  pid: number;
  acquiredAt: string;
  command: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ProjectLock {
  release(): Promise<void>;
}

export async function acquireLock(lockFile: string, command: string): Promise<ProjectLock> {
  const info: LockInfo = { pid: process.pid, acquiredAt: new Date().toISOString(), command };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockFile, "wx");
      await handle.writeFile(JSON.stringify(info));
      await handle.close();
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          await rm(lockFile, { force: true });
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let holder: LockInfo | null = null;
      try {
        holder = JSON.parse(await readFile(lockFile, "utf8")) as LockInfo;
      } catch {
        holder = null; // unreadable lock: treat as stale
      }
      if (holder && holder.pid !== process.pid && pidAlive(holder.pid)) {
        throw new ProjectLockedError(
          `Project is locked by process ${holder.pid} (${holder.command}, since ${holder.acquiredAt})`,
          holder,
        );
      }
      if (holder && holder.pid === process.pid) {
        throw new ProjectLockedError("Project lock is already held by this process", holder);
      }
      await rm(lockFile, { force: true }); // stale
    }
  }
  throw new ProjectLockedError(`Could not acquire lock ${lockFile}`);
}

export async function withLock<T>(lockFile: string, command: string, fn: () => Promise<T>): Promise<T> {
  const lock = await acquireLock(lockFile, command);
  try {
    return await fn();
  } finally {
    await lock.release();
  }
}
