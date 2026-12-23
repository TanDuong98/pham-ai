import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ProjectLockedError, ValidationError } from "../shared/errors/index.ts";
import { readJson, writeJsonAtomic, writeValidatedJson } from "../shared/utils/fs-json.ts";
import { acquireLock, withLock } from "../shared/utils/lock.ts";
import { ProjectPaths } from "../shared/utils/paths.ts";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "phamca-fs-"));
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("atomic JSON", () => {
  it("writes, reads and leaves no temp files behind", async () => {
    const file = path.join(dir, "a", "state.json");
    await writeJsonAtomic(file, { a: 1 });
    await writeJsonAtomic(file, { a: 2 });
    expect(await readJson(file, z.object({ a: z.number() }))).toEqual({ a: 2 });
    expect(await readdir(path.dirname(file))).toEqual(["state.json"]);
  });

  it("never writes data that fails its schema", async () => {
    const file = path.join(dir, "x.json");
    await writeJsonAtomic(file, { n: 1 });
    await expect(writeValidatedJson(file, z.object({ n: z.number().max(5) }), { n: 99 })).rejects.toBeInstanceOf(ValidationError);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ n: 1 });
  });

  it("reports corrupted JSON as a validation error", async () => {
    const file = path.join(dir, "bad.json");
    await writeFile(file, "{ not json");
    await expect(readJson(file, z.object({}))).rejects.toThrow(/Invalid JSON/);
  });

  it("survives many concurrent writers with a valid final document", async () => {
    const file = path.join(dir, "race.json");
    await Promise.all(Array.from({ length: 25 }, (_, i) => writeJsonAtomic(file, { i, pad: "x".repeat(5000) })));
    const doc = JSON.parse(await readFile(file, "utf8")) as { i: number };
    expect(doc.i).toBeGreaterThanOrEqual(0);
  });
});

describe("project lock", () => {
  it("is exclusive and released after use", async () => {
    const lockDir = path.join(dir, ".locks");
    const lock = await acquireLock(lockDir, "test");
    await expect(acquireLock(lockDir, "second")).rejects.toBeInstanceOf(ProjectLockedError);
    await lock.release();
    await expect(withLock(lockDir, "third", async () => "ok")).resolves.toBe("ok");
  });

  it("takes over a stale lock from a dead process", async () => {
    const lockDir = path.join(dir, ".locks");
    await mkdir(lockDir);
    // pid above macOS's maximum (99998): kill(pid, 0) reports ESRCH, i.e. confirmed dead.
    const record = { version: 1, generation: 1, nonce: "f".repeat(32), pid: 999_999_9, hostname: os.hostname(), acquiredAt: "x", command: "dead" };
    await writeFile(path.join(lockDir, "gen-000001.lock"), JSON.stringify(record));
    const lock = await acquireLock(lockDir, "live");
    expect(lock.generation).toBe(2);
    await lock.release();
  });
});

describe("ProjectPaths", () => {
  it("stores relative POSIX paths and refuses escapes", () => {
    const p = new ProjectPaths(dir, "phamca_001");
    expect(p.rel(p.outputDir("agent-01", 3))).toBe("agent-01/output/v3");
    expect(p.rel(p.reviewFile("final", 1))).toBe("final/review/v1.review.json");
    expect(() => p.abs("../other/file")).toThrow(/escapes/);
  });
});
