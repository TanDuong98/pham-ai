/**
 * Child process used by the cross-process lock tests (run with
 * `node tests/helpers/lock-child.ts <mode> ...`, Node strips the types).
 *
 *   hold <target>
 *       Acquire the lock, print READY, then wait. On the stdin line "release"
 *       release it, print RELEASED and exit. The parent may SIGKILL it instead
 *       to simulate a crash.
 *
 *   race <target> <holdersDir> <startAtMs> <deadlineMs> <holdMs>
 *       Wait until <startAtMs> (epoch ms) so all racers start together, then
 *       try to acquire until <deadlineMs>, retrying on PROJECT_LOCKED. While
 *       holding, register in <holdersDir> and count the registered holders; more
 *       than one means two processes held the lock at the same time. Prints one
 *       JSON line: { acquired, overlap, maxHolders, attempts, error }.
 */
import { readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { acquireLock } from "../../shared/utils/lock.ts";

const [mode, target, ...rest] = process.argv.slice(2);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function hold(): Promise<void> {
  const lock = await acquireLock(target!, `hold:${process.pid}`);
  process.stdout.write("READY\n");
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    if (!chunk.includes("release")) return;
    lock.release().then(
      () => {
        process.stdout.write("RELEASED\n");
        process.exit(0);
      },
      (err: unknown) => {
        process.stdout.write(`RELEASE_FAILED ${(err as Error).message}\n`);
        process.exit(3);
      },
    );
  });
}

async function race(): Promise<void> {
  const [holdersDir, startAt, deadline, holdMs] = [rest[0]!, Number(rest[1]), Number(rest[2]), Number(rest[3])];
  const result = { acquired: false, overlap: false, maxHolders: 0, attempts: 0, error: null as string | null };
  const wait = startAt - Date.now();
  if (wait > 0) await sleep(wait);
  const me = path.join(holdersDir, String(process.pid));
  while (Date.now() < deadline) {
    result.attempts++;
    let lock: Awaited<ReturnType<typeof acquireLock>>;
    try {
      lock = await acquireLock(target!, `race:${process.pid}`);
    } catch (err) {
      if ((err as { code?: string }).code === "PROJECT_LOCKED") {
        await sleep(1 + Math.random() * 6);
        continue;
      }
      result.error = `${(err as { code?: string }).code ?? ""} ${(err as Error).message}`;
      break;
    }
    await writeFile(me, "");
    const count = async (): Promise<void> => {
      const n = (await readdir(holdersDir)).length;
      result.maxHolders = Math.max(result.maxHolders, n);
      if (n > 1) result.overlap = true;
    };
    await count();
    await sleep(holdMs);
    await count();
    await unlink(me);
    await lock.release();
    result.acquired = true;
    break;
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (mode === "hold") await hold();
else if (mode === "race") await race();
else {
  process.stderr.write(`unknown mode ${mode}\n`);
  process.exit(2);
}
