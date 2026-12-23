/**
 * Lock v2 (docs/LOCKING.md). Cross-process cases use real Node child processes
 * (tests/helpers/lock-child.ts). The full 16 x 50 race is `pnpm test:stress`.
 */
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LockUnsupportedError, ProjectLockedError } from "../shared/errors/index.ts";
import { acquireLock, forceUnlock, inspectLock, withLock, type LockTarget } from "../shared/utils/lock.ts";
import { race, seedStaleLockFromCrashedProcess, spawnHolder } from "./helpers/lock-race.ts";

let dir: string;
let target: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "phamca-lock-"));
  target = path.join(dir, ".locks");
});
afterEach(async () => {
  await chmod(target, 0o755).catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

const gen = (n: number, kind: "lock" | "released" = "lock"): string => path.join(target, `gen-${String(n).padStart(6, "0")}.${kind}`);
const nonce = (c = "a"): string => c.repeat(32);

async function writeRecord(n: number, fields: Partial<Record<string, unknown>> = {}): Promise<void> {
  await mkdir(target, { recursive: true });
  const record = { version: 1, generation: n, nonce: nonce(), pid: 1, hostname: os.hostname(), acquiredAt: "2026-01-01T00:00:00.000Z", command: "seed", ...fields };
  await writeFile(gen(n), JSON.stringify(record));
}

async function files(): Promise<string[]> {
  return (await readdir(target)).sort();
}

async function deadPid(): Promise<number> {
  // Pid of a process that has just been killed (confirmed dead, not reused yet).
  return seedStaleLockFromCrashedProcess(path.join(dir, "scratch-locks"));
}

describe("lock state rules", () => {
  it("is free when nothing has been locked, and exclusive within one process", async () => {
    expect(await inspectLock(target)).toEqual({ state: "free", generation: 0 });
    const lock = await acquireLock(target, "first");
    expect(lock.generation).toBe(1);
    await expect(acquireLock(target, "second")).rejects.toThrow(/already held by this process/);
    await lock.release();
    await lock.release(); // idempotent
    expect(await inspectLock(target)).toEqual({ state: "free", generation: 1 });
    await expect(withLock(target, "third", async () => "ok")).resolves.toBe("ok");
    expect(await files()).toEqual(["gen-000001.lock", "gen-000001.released", "gen-000002.lock", "gen-000002.released"]);
  });

  it("never treats an empty lock record as stale", async () => {
    await mkdir(target, { recursive: true });
    await writeFile(gen(1), "");
    expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "corrupt-lock" });
    await expect(acquireLock(target, "test")).rejects.toBeInstanceOf(ProjectLockedError);
    expect(await files()).toEqual(["gen-000001.lock"]);
  });

  it("never treats malformed, mismatched or unreadable records as stale", async () => {
    await mkdir(target, { recursive: true });
    await writeFile(gen(1), "{ not json");
    expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "corrupt-lock" });
    await writeRecord(1, { generation: 7, pid: await deadPid() }); // content disagrees with file name
    expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "corrupt-lock" });
    await writeRecord(1, { pid: await deadPid() });
    await chmod(gen(1), 0o000);
    if (process.getuid?.() !== 0) {
      expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "corrupt-lock" });
      await expect(acquireLock(target, "test")).rejects.toBeInstanceOf(ProjectLockedError);
    }
    await chmod(gen(1), 0o644);
  });

  it("blocks on a malformed or mismatched release marker", async () => {
    await writeRecord(1, { pid: await deadPid() });
    await writeFile(gen(1, "released"), "");
    expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "corrupt-marker" });
    await writeFile(gen(1, "released"), JSON.stringify({ version: 1, generation: 1, nonce: nonce("b"), releasedAt: "x", forced: false, releasedBy: { pid: 1, hostname: "h" } }));
    expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "corrupt-marker" });
    await expect(acquireLock(target, "test")).rejects.toBeInstanceOf(ProjectLockedError);
  });

  it("blocks when the owner is on another host, even if that pid is dead here", async () => {
    await writeRecord(1, { hostname: "some-other-mac", pid: await deadPid() });
    expect(await inspectLock(target)).toMatchObject({ state: "blocked", reason: "foreign-host" });
    await expect(acquireLock(target, "test")).rejects.toThrow(/manual attention \(foreign-host\)/);
  });

  it("blocks when process liveness cannot be determined", async () => {
    await writeRecord(1, { pid: 4242 });
    const opts = { isPidAlive: () => "unknown" as const };
    expect(await inspectLock(target, opts)).toMatchObject({ state: "blocked", reason: "liveness-unknown" });
    await expect(acquireLock(target, "test", opts)).rejects.toBeInstanceOf(ProjectLockedError);
    expect(await files()).toEqual(["gen-000001.lock"]);
  });

  it("treats a process that exists but belongs to someone else (EPERM) as alive", async () => {
    await writeRecord(1, { pid: 1 }); // launchd: kill(1, 0) is EPERM for a normal user
    if (process.getuid?.() === 0) return;
    expect(await inspectLock(target)).toMatchObject({ state: "held", self: false });
    await expect(acquireLock(target, "test")).rejects.toThrow(/locked by process 1/);
  });

  it("treats our own pid with a nonce we do not hold as a dead previous owner (pid reuse)", async () => {
    await writeRecord(1, { pid: process.pid });
    expect(await inspectLock(target)).toMatchObject({ state: "stale", reason: "pid-reused" });
    const lock = await acquireLock(target, "test");
    expect(lock.generation).toBe(2);
    await lock.release();
  });

  it("fails closed if the filesystem cannot make atomic hard links", async () => {
    const link = async (): Promise<void> => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    };
    await expect(acquireLock(target, "test", { link })).rejects.toBeInstanceOf(LockUnsupportedError);
    await expect(acquireLock(target, "test", { link })).rejects.toMatchObject({ code: "LOCK_UNSUPPORTED" });
    expect(await files()).toEqual([]); // no lock, no temp file left behind
  });

  it("removes only abandoned temp files", async () => {
    await mkdir(target, { recursive: true });
    const old = path.join(target, ".tmp-old");
    const fresh = path.join(target, ".tmp-fresh");
    await writeFile(old, "x");
    await writeFile(fresh, "x");
    const past = new Date(Date.now() - 120_000);
    await utimes(old, past, past);
    const lock = await acquireLock(target, "test");
    await lock.release();
    expect(await files()).toEqual([".tmp-fresh", "gen-000001.lock", "gen-000001.released"]);
  });

  it("releases on failure inside withLock and keeps the original error", async () => {
    await expect(withLock(target, "t", async () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await inspectLock(target)).toMatchObject({ state: "free" });
  });
});

describe("ownership-safe release", () => {
  it("never releases a generation whose record is not ours", async () => {
    const lock = await acquireLock(target, "test");
    const record = JSON.parse(await readFile(gen(1), "utf8"));
    await writeFile(gen(1), JSON.stringify({ ...record, nonce: nonce("c") })); // simulated tampering
    await expect(lock.release()).rejects.toThrow(/not ours/);
    expect(await files()).toEqual(["gen-000001.lock"]); // no marker written
  });

  it("a superseded owner's release touches only its own generation", async () => {
    const a = await spawnHolder(target); // holds generation 1
    try {
      const unsure = { isPidAlive: () => "unknown" as const };
      expect(await inspectLock(target, unsure)).toMatchObject({ state: "blocked", reason: "liveness-unknown", generation: 1 });
      await expect(forceUnlock(target, { generation: 1 })).rejects.toThrow(/Refusing to unlock/); // really alive
      expect(await forceUnlock(target, { generation: 1 }, unsure)).toEqual({ superseded: 1, releasedGeneration: 2 });
      const mine = await acquireLock(target, "new-owner"); // generation 3
      expect(mine.generation).toBe(3);
      expect(await a.release()).toBe("RELEASED"); // the old owner wakes up and releases
      expect(await inspectLock(target)).toMatchObject({ state: "held", self: true, generation: 3 });
      await expect(acquireLock(target, "intruder")).rejects.toBeInstanceOf(ProjectLockedError);
      await mine.release();
      expect(await files()).toEqual([
        "gen-000001.lock",
        "gen-000001.released",
        "gen-000002.lock",
        "gen-000002.released",
        "gen-000003.lock",
        "gen-000003.released",
      ]);
      const forced = JSON.parse(await readFile(gen(2, "released"), "utf8"));
      expect(forced).toMatchObject({ forced: true, generation: 2 });
    } finally {
      await a.crash();
    }
  });
});

describe("cross-process", () => {
  it("refuses while another live process holds the lock, then acquires after it releases", async () => {
    const a = await spawnHolder(target);
    try {
      expect(await inspectLock(target)).toMatchObject({ state: "held", self: false, record: { pid: a.pid } });
      await expect(acquireLock(target, "b")).rejects.toThrow(new RegExp(`locked by process ${a.pid}`));
      expect(await a.release()).toBe("RELEASED");
      const lock = await acquireLock(target, "b");
      expect(lock.generation).toBe(2);
      await lock.release();
    } finally {
      await a.crash();
    }
  });

  it("takes over the lock of a crashed (SIGKILLed) owner, keeping its record", async () => {
    const pid = await seedStaleLockFromCrashedProcess(target);
    expect(await inspectLock(target)).toMatchObject({ state: "stale", reason: "owner-dead", record: { pid } });
    const lock = await acquireLock(target, "next");
    expect(lock.generation).toBe(2);
    await lock.release();
    expect(await files()).toEqual(["gen-000001.lock", "gen-000002.lock", "gen-000002.released"]);
  });

  it("never takes over a live owner's lock whose record was corrupted", async () => {
    const a = await spawnHolder(target);
    try {
      await writeFile(gen(1), "");
      await expect(acquireLock(target, "b")).rejects.toBeInstanceOf(ProjectLockedError);
      expect(await files()).toEqual(["gen-000001.lock"]);
    } finally {
      await a.crash();
    }
  });

  it("lets exactly one of many concurrent in-process callers take over a stale lock", async () => {
    await seedStaleLockFromCrashedProcess(target);
    const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => acquireLock(target, `c${i}`)));
    const won = results.filter((r) => r.status === "fulfilled");
    expect(won).toHaveLength(1);
    for (const r of results) if (r.status === "rejected") expect(r.reason).toBeInstanceOf(ProjectLockedError);
    await (won[0] as PromiseFulfilledResult<Awaited<ReturnType<typeof acquireLock>>>).value.release();
  });

  it("8 processes x 8 trials racing for a crashed owner's lock: never two holders", async () => {
    const failures: string[] = [];
    for (let trial = 0; trial < 8; trial++) {
      const t = path.join(dir, `trial-${trial}`, ".locks");
      await mkdir(path.dirname(t), { recursive: true });
      await seedStaleLockFromCrashedProcess(t);
      const results = await race(t, 8);
      if (results.some((r) => r.overlap)) failures.push(`trial ${trial}: ${Math.max(...results.map((r) => r.maxHolders))} simultaneous holders`);
      for (const r of results) if (r.error || !r.acquired) failures.push(`trial ${trial}: ${r.error ?? "never acquired"}`);
    }
    expect(failures).toEqual([]);
  }, 120_000);
});

describe("manual unlock", () => {
  it("refuses a free lock, a live owner, our own lock and a stale generation number", async () => {
    await expect(forceUnlock(target, { generation: 0 })).rejects.toThrow(/not held/);
    const lock = await acquireLock(target, "mine");
    await expect(forceUnlock(target, { generation: 1 })).rejects.toThrow(/already held by this process/);
    await lock.release();
    const pid = await deadPid();
    await writeRecord(2, { pid, nonce: nonce("d") });
    await expect(forceUnlock(target, { generation: 1 })).rejects.toThrow(/generation changed/);
    expect(await forceUnlock(target, { generation: 2 })).toEqual({ superseded: 2, releasedGeneration: 3 });
    expect(await inspectLock(target)).toEqual({ state: "free", generation: 3 });
  });

  it("clears a corrupt lock only through an explicit unlock, keeping the evidence", async () => {
    await mkdir(target, { recursive: true });
    await writeFile(gen(1), "");
    await forceUnlock(target, { generation: 1 });
    const lock = await acquireLock(target, "after");
    expect(lock.generation).toBe(3);
    await lock.release();
    expect(await readFile(gen(1), "utf8")).toBe("");
  });

  it("treats a legacy .lock file as blocking until it is removed, never removing a live owner's", async () => {
    const t: LockTarget = { dir: target, legacyFile: path.join(dir, ".lock") };
    const a = await spawnHolder(path.join(dir, "other-locks")); // just a live process
    try {
      await writeFile(t.legacyFile!, JSON.stringify({ pid: a.pid, acquiredAt: "x", command: "old" }));
      expect(await inspectLock(t)).toMatchObject({ state: "blocked", reason: "legacy-lock" });
      await expect(acquireLock(t, "new")).rejects.toThrow(/legacy-lock/);
      await expect(forceUnlock(t, { generation: 0 })).rejects.toThrow(/legacy lock file/);
      await expect(forceUnlock(t, { legacy: true })).rejects.toThrow(new RegExp(`process ${a.pid} is alive`));
    } finally {
      await a.crash();
    }
    // owner now dead → removable on request; an empty legacy file is removable too
    expect(await forceUnlock(t, { legacy: true })).toEqual({ superseded: "legacy", releasedGeneration: null });
    await writeFile(t.legacyFile!, "");
    await expect(acquireLock(t, "new")).rejects.toBeInstanceOf(ProjectLockedError);
    await forceUnlock(t, { legacy: true });
    const lock = await acquireLock(t, "new");
    await lock.release();
  });
});
