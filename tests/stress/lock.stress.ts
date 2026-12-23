/**
 * Lock v2 stress test (docs/LOCKING.md): 16 real processes x 50 trials race
 * for the lock of a crashed owner. Run with `pnpm test:stress`. Required for
 * accepting any change to shared/utils/lock.ts.
 */
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { race, seedStaleLockFromCrashedProcess } from "../helpers/lock-race.ts";

const PROCESSES = 16;
const TRIALS = 50;
const root = await mkdtemp(path.join(os.tmpdir(), "phamca-lock-stress-"));
afterAll(async () => rm(root, { recursive: true, force: true }));

describe(`lock stress: ${PROCESSES} processes x ${TRIALS} trials`, () => {
  it("never has two simultaneous holders, and every process eventually acquires", async () => {
    const failures: string[] = [];
    let maxHolders = 0;
    let acquisitions = 0;
    for (let trial = 0; trial < TRIALS; trial++) {
      const target = path.join(root, `trial-${trial}`, ".locks");
      await mkdir(path.dirname(target), { recursive: true });
      await seedStaleLockFromCrashedProcess(target); // every trial starts from a crashed owner
      const results = await race(target, PROCESSES, { holdMs: 3, deadlineMs: 60_000 });
      for (const r of results) {
        maxHolders = Math.max(maxHolders, r.maxHolders);
        if (r.acquired) acquisitions++;
        if (r.overlap) failures.push(`trial ${trial}: ${r.maxHolders} simultaneous holders`);
        if (r.error || !r.acquired) failures.push(`trial ${trial}: ${r.error ?? "never acquired"}`);
      }
      // Gap-free generations: 1 crashed owner + one generation per acquisition.
      const locks = (await readdir(target)).filter((n) => n.endsWith(".lock"));
      if (locks.length !== PROCESSES + 1) failures.push(`trial ${trial}: ${locks.length} generations, expected ${PROCESSES + 1}`);
    }
    process.stdout.write(`lock stress: ${acquisitions} acquisitions, max simultaneous holders ${maxHolders}\n`);
    expect(failures).toEqual([]);
    expect(maxHolders).toBe(1);
    expect(acquisitions).toBe(PROCESSES * TRIALS);
  });
});
