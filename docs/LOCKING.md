# Project lock protocol (Lock v2)

Every command that changes a project (create, run, review, resume, cancel, unlock) holds that
project's lock for its whole duration. The lock guarantees **at most one owner at any time**,
across processes on this Mac.

Implementation: [`shared/utils/lock.ts`](../shared/utils/lock.ts). Tests: `tests/lock.test.ts`
(normal suite, includes an 8 processes × 8 trials race) and `tests/stress/lock.stress.ts`
(`pnpm test:stress`, 16 processes × 50 trials).

## 1. Design rule

> No process ever deletes, renames or rewrites a lock file that could belong to a live owner.
> Every change of ownership is an **exclusive creation of a new file name**.

POSIX has no "delete this path only if it is still the same file". Any protocol that removes or
renames the shared lock path, for example to take over a stale lock, can remove a lock that
another process has just created. Each step can be atomic and the sequence still be unsafe.
This design never needs such a step.

## 2. On-disk layout

```
projects/<id>/.locks/
├── gen-000001.lock        lock record, immutable
├── gen-000001.released    release marker, immutable
├── gen-000002.lock
└── .tmp-<nonce>           private temp file (never a lock; may be cleaned up)
```

**Lock record** (`gen-N.lock`): `{ version: 1, generation, nonce, pid, hostname, acquiredAt, command }`.

**Release marker** (`gen-N.released`): `{ version: 1, generation, nonce, releasedAt, forced, releasedBy: { pid, hostname } }`.

- Both files are written to a private temp file, fsynced, then published with `link(temp, final)`.
  `link` is atomic and fails with `EEXIST` if the final name exists. A reader therefore only ever
  sees a complete record, never an empty or partially written one.
- `nonce` is 128 random bits, unique per acquisition. `generation` is unique per lock directory,
  because two files can never have the same name.
- Files are never deleted or modified by the protocol. The generations present are therefore
  always exactly `1..M` with no gaps.

## 3. Deciding who holds the lock

Let `M` be the highest generation present.

| Condition | State | `acquire` does |
|---|---|---|
| No generations | `free` | claim generation 1 |
| `gen-M.released` exists, parses, and its `nonce` equals `gen-M.lock`'s nonce | `free` | claim `M+1` |
| `gen-M.lock` empty, malformed or unreadable | `blocked` (corrupt-lock) | refuse; manual `unlock` |
| `gen-M.released` present but malformed or nonce mismatch | `blocked` (corrupt-marker) | refuse; manual `unlock` |
| Record hostname ≠ this host | `blocked` (foreign-host) | refuse; manual `unlock` |
| Record pid = this process, and the nonce is in this process's held set | `held` (self) | refuse ("already held by this process") |
| Record pid = this process, nonce **not** held by this process | `stale` (pid-reused) | claim `M+1` |
| `kill(pid, 0)` succeeds or fails with `EPERM` | `held` | refuse |
| `kill(pid, 0)` fails with `ESRCH` | `stale` (owner dead) | claim `M+1` |
| `kill(pid, 0)` fails with any other error | `blocked` (liveness-unknown) | refuse; manual `unlock` |

Further rules:
- A lock is only ever **automatically** stale when the hostname matches **and** the owner's PID is
  confirmed dead. Empty, malformed or unreadable metadata is never treated as stale.
- On a host, at most one live process has a given PID. So a record carrying this process's own
  PID, with a nonce this process doesn't hold, must come from a dead earlier process that had the
  same PID.
- The set of nonces this process holds is stored on `globalThis` under
  `Symbol.for("phamca.lock.held")`, so it survives duplicate module instances. A nonce is added
  **before** its record is published (step 5) and removed again if publishing fails. Otherwise a
  concurrent `acquire` in the same process could see the brand-new record (our PID, a nonce not
  yet in the set) as a dead earlier owner with a reused PID, and supersede it.

## 4. Acquisition (including stale takeover)

```
repeat (at most 8 attempts):
  1. check legacy ".lock" file (section 7); refuse if present
  2. read state (section 3)
  3. if held or blocked → throw ProjectLockedError (details include the record)
  4. target = M + 1          (M = 0 when the directory is empty)
  5. add the fresh nonce to the held set (in flight);
     write record {generation: target, nonce} to .tmp-<random>, fsync
  6. link(.tmp-<random>, gen-<target>.lock)
       EEXIST                       → someone else claimed target; unlink temp;
                                      drop the nonce from the held set; next attempt
       EPERM/ENOTSUP/EXDEV/ENOSYS…  → unlink temp; throw LOCK_UNSUPPORTED (fail closed)
  7. unlink temp
  8. verify ownership: re-read state; require M' = target and gen-<target>.lock nonce = ours
       otherwise → write our own release marker for <target> and throw ProjectLockedError
  9. return handle {generation: target, nonce} (the nonce stays in the held set)
throw ProjectLockedError (contention)
```

**Why at most one owner exists:**
- Step 6 succeeds only if `gen-<target>.lock` didn't exist. Generations are gap-free, so this
  proves that `target` is now the highest generation.
- A higher generation is only created when the current highest is free, stale (owner confirmed
  dead), or manually unlocked. A live owner is therefore never superseded automatically.

**Stale takeover verification:**
- The takeover is the step-6 `link`. It succeeds only if no one else changed the generation
  since step 2 (otherwise `gen-<target>.lock` would exist).
- Step 8 re-reads the directory after publishing and refuses to continue if anything other than
  its own record is the highest generation.

## 5. Release

```
1. read gen-<G>.lock (G = handle's generation); require nonce = handle's nonce
     otherwise → throw, write nothing
2. publish gen-<G>.released {nonce} via temp + link
     EEXIST → already released by this handle (idempotent) if the nonce matches; otherwise throw
3. remove the nonce from the held set
```

- A process can only ever write the release marker of **its own** generation with **its own**
  nonce. It never deletes or touches another generation.
- If its generation has already been superseded (only possible through a manual `unlock`), its
  marker is harmless. Ownership is decided by the highest generation alone.

## 6. Manual unlock (`phamca unlock`)

```
pnpm phamca unlock <projectId>                         # show lock metadata and state
pnpm phamca unlock <projectId> --generation M          # release (asks for confirmation)
pnpm phamca unlock <projectId> --generation M --yes    # non-interactive confirmation
pnpm phamca unlock <projectId> --legacy [--yes]        # remove a pre-v2 .lock file
```

1. Show the full metadata (generation, pid, hostname, acquiredAt, command, state, reason).
2. Refuse if the state is `free`, or `held` (live local owner, or this process). `--yes` cannot
   override this.
3. Require `--generation` to equal the current `M`, plus explicit confirmation: an interactive
   `y`, or `--yes` when stdin is not a terminal.
4. Supersede generation M: re-check the state, then claim `M+1` exactly as in section 4. If
   `gen-(M+1).lock` already exists, the generation changed; abort. Then immediately publish the
   release marker for `M+1`. The record of generation `M` is kept, not deleted.
5. A legacy `.lock` file (section 7) is shown the same way. It is deleted only after confirmation,
   and only if its recorded PID is not alive.

## 7. Legacy `.lock` files

Before Lock v2, the lock was a single `.lock` file. The new code never creates one.

If such a file exists, it **always blocks**: it has no hostname, so the stale rule can't be
satisfied. It is cleared with `phamca unlock`. Running old and new versions of the tool against
the same project at the same time is not supported.

## 8. Temp files

`.tmp-*` files are private to the process that created them and are never treated as locks.
`acquire` deletes temp files older than 60 seconds, left behind by crashes. Deleting a temp file
can at worst make a still-running publisher's `link` fail with `ENOENT`; that publisher then
reports an error, and no lock is created.

## 9. Filesystem assumptions and limitations

- **Required:** `link(2)` is atomic and fails with `EEXIST` when the target exists; readers of a
  directory see every entry created before the read began. APFS and HFS+ satisfy both.
- **Fail closed:** if `link` is unsupported (`EPERM`, `ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`, `EXDEV`,
  `EMLINK`), acquisition fails with `LOCK_UNSUPPORTED`. There is no fallback to a weaker method.
  This can happen on exFAT/FAT volumes and some network or cloud-provider filesystems.
- **Single host:** liveness is checked with `kill(pid, 0)`, which only works on this host.
  Records from another hostname are never stale automatically. A project folder synced between
  Macs (for example via iCloud) gets no cross-machine exclusion beyond that.
- **Hostname changes:** if macOS renames the host (network changes can do this) while a crashed
  process's lock remains, that lock is reported as `foreign-host` and needs `phamca unlock`.
- **PID reuse:** if a crashed owner's PID is reused by an unrelated process, the dead lock looks
  held. This is fail safe (a false "locked") and is resolved with `phamca unlock` once you have
  checked that the process is unrelated. Process start times are deliberately not compared.
- **Durability:** lock files are not fsynced at the directory level. After a power loss every
  owner is dead anyway, so a lost or orphaned record is either absent or stale.
- **Growth:** each command adds two small files (about 200 bytes each). Pruning is not
  implemented.
- **No waiting:** acquisition fails immediately when the lock is held. Commands don't queue.
