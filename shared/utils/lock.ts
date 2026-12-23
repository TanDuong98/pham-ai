/**
 * Per-project exclusive lock — Lock v2, a generation-ticket protocol.
 * The full protocol, its proofs and its limits are in docs/LOCKING.md; read it
 * before changing anything here.
 *
 * In short: the lock is a directory of immutable files. Acquiring means
 * publishing `gen-<M+1>.lock` with link(2) (atomic, fails if the name exists);
 * releasing means publishing `gen-<G>.released` carrying the owner's nonce.
 * Nothing is ever deleted or rewritten, so a lock owned by a live process can
 * never be removed by anyone else. A lock is taken over automatically only
 * when its record is valid, from this host, and its PID is confirmed dead;
 * anything uncertain blocks and needs `phamca unlock`.
 */
import { randomBytes } from "node:crypto";
import { link, lstat, mkdir, open, readdir, readFile, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { LockUnsupportedError, ProjectLockedError } from "../errors/index.ts";

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

const LockRecordSchema = z.strictObject({
  version: z.literal(1),
  generation: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  pid: z.number().int().positive().max(2 ** 31 - 1),
  hostname: z.string().min(1),
  acquiredAt: z.string().min(1),
  command: z.string(),
});
export type LockRecord = z.infer<typeof LockRecordSchema>;

const ReleaseMarkerSchema = z.strictObject({
  version: z.literal(1),
  generation: z.number().int().positive(),
  nonce: z.string().regex(/^[0-9a-f]{32}$/),
  releasedAt: z.string().min(1),
  forced: z.boolean(),
  releasedBy: z.strictObject({ pid: z.number().int().positive(), hostname: z.string().min(1) }),
});
export type ReleaseMarker = z.infer<typeof ReleaseMarkerSchema>;

/** Where a lock lives. A plain string is the lock directory. */
export interface LockTarget {
  /** Directory holding the generation files (e.g. `<project>/.locks`). */
  dir: string;
  /** Pre-v2 single lock file (e.g. `<project>/.lock`); if present it always blocks. */
  legacyFile?: string;
}

export type Liveness = "alive" | "dead" | "unknown";

export interface LockOptions {
  /** Defaults to os.hostname(). */
  hostname?: string;
  /** Defaults to a `kill(pid, 0)` probe. */
  isPidAlive?: (pid: number) => Liveness;
  /** Defaults to fs.promises.link. Injectable to test the fail-closed path. */
  link?: (existing: string, newPath: string) => Promise<void>;
}

export type BlockedReason = "corrupt-lock" | "corrupt-marker" | "foreign-host" | "liveness-unknown" | "legacy-lock";

export type LockState =
  | { state: "free"; generation: number }
  | { state: "held"; generation: number; record: LockRecord; self: boolean }
  | { state: "stale"; generation: number; record: LockRecord; reason: "owner-dead" | "pid-reused" }
  | { state: "blocked"; generation: number; record: LockRecord | null; reason: BlockedReason; detail: string; legacy?: LegacyLockInfo };

export interface LegacyLockInfo {
  file: string;
  /** Parsed content, or null if empty/unreadable/malformed. */
  content: { pid?: unknown; acquiredAt?: unknown; command?: unknown } | null;
  raw: string;
}

export interface ProjectLock {
  readonly generation: number;
  readonly nonce: string;
  release(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const MAX_ATTEMPTS = 8;
const TEMP_MAX_AGE_MS = 60_000;
const UNSUPPORTED_LINK_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK"]);
const GEN_FILE = /^gen-(\d{6,})\.(lock|released)$/;

/**
 * Nonces this process holds or is in the middle of acquiring. Shared through
 * globalThis so duplicate module instances agree. In-flight nonces are added
 * BEFORE publishing, so a concurrent acquire in this process sees our record
 * as held-by-self, never as a dead process with a reused PID.
 */
const HELD_KEY = Symbol.for("phamca.lock.held");
const held: Set<string> = ((globalThis as Record<symbol, unknown>)[HELD_KEY] as Set<string> | undefined) ??
  ((globalThis as Record<symbol, unknown>)[HELD_KEY] = new Set<string>());

function normalize(target: string | LockTarget): LockTarget {
  return typeof target === "string" ? { dir: target } : target;
}

function genName(generation: number, kind: "lock" | "released"): string {
  return `gen-${String(generation).padStart(6, "0")}.${kind}`;
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

export function probePid(pid: number): Liveness {
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    const code = errCode(err);
    if (code === "EPERM") return "alive"; // exists, owned by someone else
    if (code === "ESRCH") return "dead";
    return "unknown";
  }
}

/** Write `data` to a private temp file, fsync it, and publish it at `final` via link(2). */
async function publish(dir: string, final: string, data: string, linkImpl: NonNullable<LockOptions["link"]>): Promise<"ok" | "exists"> {
  const temp = path.join(dir, `.tmp-${randomBytes(16).toString("hex")}`);
  const handle = await open(temp, "wx", 0o644);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await linkImpl(temp, path.join(dir, final));
    return "ok";
  } catch (err) {
    const code = errCode(err);
    if (code === "EEXIST") return "exists";
    if (code && UNSUPPORTED_LINK_CODES.has(code)) {
      throw new LockUnsupportedError(
        `The filesystem holding ${dir} does not support atomic hard links (${code}); refusing to lock without them. See docs/LOCKING.md.`,
        { dir, code },
      );
    }
    throw err;
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (err) {
    if (errCode(err) === "ENOENT") return null;
    throw err;
  }
}

async function readLegacy(file: string | undefined): Promise<LegacyLockInfo | null> {
  if (!file) return null;
  try {
    await lstat(file);
  } catch (err) {
    if (errCode(err) === "ENOENT") return null;
    throw err;
  }
  let raw = "";
  try {
    raw = await readFile(file, "utf8");
  } catch {
    raw = "";
  }
  let content: LegacyLockInfo["content"] = null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object") content = parsed as LegacyLockInfo["content"];
  } catch {
    content = null;
  }
  return { file, content, raw };
}

/** Highest generation present (0 if none), plus its record/marker parse results. */
async function scan(dir: string): Promise<{ generation: number; lockRaw: string | null; markerRaw: string | null }> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (err) {
    if (errCode(err) === "ENOENT") return { generation: 0, lockRaw: null, markerRaw: null };
    throw err;
  }
  let max = 0;
  for (const name of names) {
    const m = GEN_FILE.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isSafeInteger(n) || n < 1 || genName(n, m[2] as "lock" | "released") !== name) continue;
    if (m[2] === "lock" && n > max) max = n;
    if (m[2] === "released" && n > max) max = n; // a marker without its record is corrupt; surfaced below
  }
  if (max === 0) return { generation: 0, lockRaw: null, markerRaw: null };
  return {
    generation: max,
    lockRaw: await readText(path.join(dir, genName(max, "lock"))).catch(() => ""),
    markerRaw: await readText(path.join(dir, genName(max, "released"))).catch(() => ""),
  };
}

function parseJson<T>(raw: string, schema: z.ZodType<T>): T | null {
  try {
    const res = schema.safeParse(JSON.parse(raw));
    return res.success ? res.data : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Inspection
// ---------------------------------------------------------------------------

/** Decide who holds the lock (docs/LOCKING.md §3). Never modifies anything. */
export async function inspectLock(target: string | LockTarget, options: LockOptions = {}): Promise<LockState> {
  const t = normalize(target);
  const hostname = options.hostname ?? os.hostname();
  const isPidAlive = options.isPidAlive ?? probePid;
  const { generation, lockRaw, markerRaw } = await scan(t.dir);

  const legacy = await readLegacy(t.legacyFile);
  if (legacy) {
    return {
      state: "blocked",
      generation,
      record: null,
      reason: "legacy-lock",
      detail: `A pre-v2 lock file exists at ${legacy.file}; it always blocks until removed with 'phamca unlock'.`,
      legacy,
    };
  }
  if (generation === 0) return { state: "free", generation: 0 };

  const record = lockRaw === null ? null : parseJson(lockRaw, LockRecordSchema);
  if (!record || record.generation !== generation) {
    return {
      state: "blocked",
      generation,
      record: null,
      reason: "corrupt-lock",
      detail: lockRaw === null ? `Generation ${generation} has a release marker but no lock record.` : `Lock record of generation ${generation} is empty, malformed or unreadable.`,
    };
  }
  if (markerRaw !== null) {
    const marker = parseJson(markerRaw, ReleaseMarkerSchema);
    if (marker && marker.generation === generation && marker.nonce === record.nonce) return { state: "free", generation };
    return { state: "blocked", generation, record, reason: "corrupt-marker", detail: `Release marker of generation ${generation} is malformed or does not match its lock record.` };
  }
  if (record.hostname !== hostname) {
    return { state: "blocked", generation, record, reason: "foreign-host", detail: `Lock is held by host "${record.hostname}" (this host is "${hostname}"); its owner cannot be checked from here.` };
  }
  if (record.pid === process.pid) {
    if (held.has(record.nonce)) return { state: "held", generation, record, self: true };
    return { state: "stale", generation, record, reason: "pid-reused" };
  }
  const liveness = isPidAlive(record.pid);
  if (liveness === "alive") return { state: "held", generation, record, self: false };
  if (liveness === "dead") return { state: "stale", generation, record, reason: "owner-dead" };
  return { state: "blocked", generation, record, reason: "liveness-unknown", detail: `Could not determine whether process ${record.pid} is alive.` };
}

function lockedError(s: Exclude<LockState, { state: "free" } | { state: "stale" }>): ProjectLockedError {
  if (s.state === "held") {
    const r = s.record;
    const msg = s.self
      ? `Project lock is already held by this process (generation ${s.generation}, ${r.command})`
      : `Project is locked by process ${r.pid} on ${r.hostname} (${r.command}, since ${r.acquiredAt}, generation ${s.generation})`;
    return new ProjectLockedError(msg, s);
  }
  return new ProjectLockedError(`Project lock needs manual attention (${s.reason}): ${s.detail}`, s);
}

// ---------------------------------------------------------------------------
// Acquire / release
// ---------------------------------------------------------------------------

async function cleanupTemps(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(".tmp-")) continue;
    const file = path.join(dir, name);
    try {
      const st = await lstat(file);
      if (now - st.mtimeMs > TEMP_MAX_AGE_MS) await unlink(file);
    } catch {
      // gone or unreadable: not ours to worry about
    }
  }
}

function makeRecord(generation: number, nonce: string, command: string, hostname: string): LockRecord {
  return { version: 1, generation, nonce, pid: process.pid, hostname, acquiredAt: new Date().toISOString(), command };
}

/**
 * Publish `gen-<generation>.lock` for this process. Returns false if the name
 * already exists (someone else claimed that generation). The nonce must
 * already be in `held`.
 */
async function claim(dir: string, record: LockRecord, linkImpl: NonNullable<LockOptions["link"]>): Promise<boolean> {
  return (await publish(dir, genName(record.generation, "lock"), `${JSON.stringify(record)}\n`, linkImpl)) === "ok";
}

async function writeMarker(dir: string, generation: number, nonce: string, forced: boolean, hostname: string, linkImpl: NonNullable<LockOptions["link"]>): Promise<void> {
  const marker: ReleaseMarker = { version: 1, generation, nonce, releasedAt: new Date().toISOString(), forced, releasedBy: { pid: process.pid, hostname } };
  const res = await publish(dir, genName(generation, "released"), `${JSON.stringify(marker)}\n`, linkImpl);
  if (res === "exists") {
    const existing = parseJson((await readText(path.join(dir, genName(generation, "released")))) ?? "", ReleaseMarkerSchema);
    if (!existing || existing.nonce !== nonce) {
      throw new ProjectLockedError(`Release marker for generation ${generation} already exists with a different owner`, { generation });
    }
  }
}

function handle(dir: string, generation: number, nonce: string, hostname: string, linkImpl: NonNullable<LockOptions["link"]>): ProjectLock {
  let released = false;
  return {
    generation,
    nonce,
    async release() {
      if (released) return;
      const record = parseJson((await readText(path.join(dir, genName(generation, "lock")))) ?? "", LockRecordSchema);
      if (!record || record.nonce !== nonce) {
        throw new ProjectLockedError(`Refusing to release generation ${generation}: its record is not ours`, { generation });
      }
      await writeMarker(dir, generation, nonce, false, hostname, linkImpl);
      released = true;
      held.delete(nonce);
    },
  };
}

/** Acquire the lock (docs/LOCKING.md §4). Throws ProjectLockedError if it is held or needs manual attention. */
export async function acquireLock(target: string | LockTarget, command: string, options: LockOptions = {}): Promise<ProjectLock> {
  const t = normalize(target);
  const hostname = options.hostname ?? os.hostname();
  const linkImpl = options.link ?? link;
  await mkdir(t.dir, { recursive: true });
  await cleanupTemps(t.dir);

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const s = await inspectLock(t, options);
    if (s.state === "held" || s.state === "blocked") throw lockedError(s);

    const nonce = randomBytes(16).toString("hex");
    const record = makeRecord(s.generation + 1, nonce, command, hostname);
    held.add(nonce);
    let won = false;
    try {
      won = await claim(t.dir, record, linkImpl);
    } finally {
      if (!won) held.delete(nonce);
    }
    if (!won) continue; // someone claimed that generation first; re-read

    // Verify ownership after publishing: ours must be the highest generation.
    const after = await inspectLock(t, options);
    if (after.state === "held" && after.self && after.generation === record.generation && after.record.nonce === nonce) {
      return handle(t.dir, record.generation, nonce, hostname, linkImpl);
    }
    // Should be impossible (gap-free generations); give our generation back and refuse.
    await writeMarker(t.dir, record.generation, nonce, false, hostname, linkImpl).catch(() => undefined);
    held.delete(nonce);
    throw new ProjectLockedError(`Lost lock generation ${record.generation} during verification`, after);
  }
  throw new ProjectLockedError(`Could not acquire lock in ${t.dir}: too much contention, try again`);
}

export async function withLock<T>(target: string | LockTarget, command: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  const lock = await acquireLock(target, command, options);
  let result: T;
  try {
    result = await fn();
  } catch (err) {
    // The operation's error matters more. If release fails too, the lock stays
    // with this process and becomes stale (recoverable) once it exits.
    await lock.release().catch(() => undefined);
    throw err;
  }
  await lock.release();
  return result;
}

// ---------------------------------------------------------------------------
// Manual unlock
// ---------------------------------------------------------------------------

export interface ForceUnlockResult {
  /** Generation that was superseded, or "legacy" if the legacy file was removed. */
  superseded: number | "legacy";
  /** The generation that was claimed and immediately released to supersede it. */
  releasedGeneration: number | null;
}

/**
 * Manually clear a stale or blocked lock (docs/LOCKING.md §6). Refuses a free
 * lock and a lock held by a live local process (or by this process), and
 * refuses if `expected` no longer matches the current generation. The caller
 * is responsible for showing the metadata and obtaining confirmation first.
 */
export async function forceUnlock(
  target: string | LockTarget,
  expected: { generation: number } | { legacy: true },
  options: LockOptions = {},
): Promise<ForceUnlockResult> {
  const t = normalize(target);
  const hostname = options.hostname ?? os.hostname();
  const linkImpl = options.link ?? link;
  const s = await inspectLock(t, options);
  if (s.state === "free") throw new ProjectLockedError("Lock is not held; nothing to unlock", s);
  if (s.state === "held") throw new ProjectLockedError(`Refusing to unlock: ${lockedError(s).message}`, s);

  if ("legacy" in expected) {
    if (s.state !== "blocked" || s.reason !== "legacy-lock" || !s.legacy) throw new ProjectLockedError("There is no legacy lock file to remove", s);
    const pid = s.legacy.content?.pid;
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
      const liveness = pid === process.pid ? "alive" : (options.isPidAlive ?? probePid)(pid);
      if (liveness !== "dead") throw new ProjectLockedError(`Refusing to remove legacy lock: process ${pid} is ${liveness === "alive" ? "alive" : "of unknown liveness"}`, s);
    }
    await unlink(s.legacy.file).catch((err: unknown) => {
      if (errCode(err) !== "ENOENT") throw err;
    });
    return { superseded: "legacy", releasedGeneration: null };
  }

  if (s.state === "blocked" && s.reason === "legacy-lock") {
    throw new ProjectLockedError("A legacy lock file blocks this project; remove it first (unlock --legacy)", s);
  }
  if (s.generation !== expected.generation) {
    throw new ProjectLockedError(`Lock generation changed (expected ${expected.generation}, found ${s.generation}); re-check before unlocking`, s);
  }
  await mkdir(t.dir, { recursive: true });
  const nonce = randomBytes(16).toString("hex");
  const record = makeRecord(s.generation + 1, nonce, "unlock", hostname);
  held.add(nonce);
  try {
    if (!(await claim(t.dir, record, linkImpl))) {
      throw new ProjectLockedError(`Lock generation changed while unlocking (generation ${record.generation} already exists); nothing was changed`, { generation: record.generation });
    }
    await writeMarker(t.dir, record.generation, nonce, true, hostname, linkImpl);
  } finally {
    held.delete(nonce);
  }
  return { superseded: s.generation, releasedGeneration: record.generation };
}
