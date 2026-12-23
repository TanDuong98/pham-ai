/**
 * Filesystem primitives. The filesystem is the single source of truth, so
 * every JSON write goes through `writeJsonAtomic`: write to a unique temp file
 * in the same directory, fsync, then rename over the target. rename(2) is
 * atomic on the same filesystem, so readers see either the old or the new
 * document, never a half-written one.
 */
import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import { NotFoundError, ValidationError } from "../errors/index.ts";
import { sha256 } from "./hash.ts";
import { formatZodIssues } from "./zod-format.ts";

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function isNonEmptyFile(p: string): Promise<boolean> {
  try {
    const s = await stat(p);
    return s.isFile() && s.size > 0;
  } catch {
    return false;
  }
}

/** Atomically write raw bytes/text: temp file + fsync + rename. */
export async function writeFileAtomic(target: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(target);
  await ensureDir(dir);
  const tmp = path.join(dir, `.${path.basename(target)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  const handle = await open(tmp, "w");
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, target);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Serialize deterministically (2-space indent, trailing newline) and write atomically. */
export async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  await writeFileAtomic(target, `${JSON.stringify(value, null, 2)}\n`);
}

/** Validate with a schema first, then write atomically. Invalid data never reaches disk. */
export async function writeValidatedJson<S extends z.ZodType>(
  target: string,
  schema: S,
  value: z.input<S>,
): Promise<z.output<S>> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ValidationError(`Refusing to write invalid JSON to ${target}`, formatZodIssues(parsed.error));
  }
  await writeJsonAtomic(target, parsed.data);
  return parsed.data;
}

async function readRaw(file: string): Promise<Buffer> {
  try {
    return await readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new NotFoundError(`File not found: ${file}`);
    throw err;
  }
}

function parseRaw(file: string, raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString("utf8")) as unknown;
  } catch (err) {
    throw new ValidationError(`Invalid JSON in ${file}`, [(err as Error).message]);
  }
}

export async function readJsonUnknown(file: string): Promise<unknown> {
  return parseRaw(file, await readRaw(file));
}

/**
 * Read and validate a JSON file, also returning the sha256 of the exact bytes
 * that were parsed. Used as a compare-and-swap token: re-read before writing
 * and refuse if the hash moved.
 */
export async function readJsonWithHash<S extends z.ZodType>(file: string, schema: S): Promise<{ value: z.output<S>; sha256: string }> {
  const raw = await readRaw(file);
  const parsed = schema.safeParse(parseRaw(file, raw));
  if (!parsed.success) {
    throw new ValidationError(`Schema validation failed for ${file}`, formatZodIssues(parsed.error));
  }
  return { value: parsed.data, sha256: sha256(raw) };
}

/** Read and validate a JSON file. */
export async function readJson<S extends z.ZodType>(file: string, schema: S): Promise<z.output<S>> {
  const data = await readJsonUnknown(file);
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    throw new ValidationError(`Schema validation failed for ${file}`, formatZodIssues(parsed.error));
  }
  return parsed.data;
}

export async function readJsonIfExists<S extends z.ZodType>(file: string, schema: S): Promise<z.output<S> | null> {
  if (!(await pathExists(file))) return null;
  return readJson(file, schema);
}

/** Append one JSON line (used for append-only journals). */
export async function appendJsonLine(file: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(file));
  const handle = await open(file, "a");
  try {
    await handle.writeFile(`${JSON.stringify(value)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function listDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  await walk(dir);
  return out.sort();
}
