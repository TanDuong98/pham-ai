# Pham Ca AI – Architecture Audit

| | |
|---|---|
| Date | 2026-12-22 |
| Scope | Whole repository at commit `53867ba` ("First commit"), working tree clean |
| Type | Audit only. No source, config or dependency was changed. This file is the only addition. |
| Environment | macOS (Darwin 25.6), Node v24.14.0, pnpm 12.30.1 via Corepack, CapCut installed (`com.lemon.lvoverseas`), **Hammerspoon not installed** |

---

## 1. Executive summary

The codebase is a sound base. Its structure is a clean modular monolith:

- one orchestrator that is the only workflow authority;
- a state machine of pure transition functions;
- Zod contracts at the important boundaries;
- versioned output directories, a checkpoint journal, and a project lock;
- deterministic TypeScript for everything except script writing.

`tsc` is clean and all 67 Vitest tests pass.

Several guarantees that the docs claim do **not fully hold**. I reproduced each one below with a probe script run against the unmodified code:

1. **The project lock can be held by several processes at once** (High). When a stale lock exists, which every Ctrl-C or crash leaves behind, 2 to 4 of 16 concurrent processes acquired the lock simultaneously in **7 of 7** trials. A lock file whose contents haven't been written yet is also treated as stale.
2. **"Exact approved upstream" is only partly enforced** (High). Approved output files are hash-locked. Several other files they depend on are not: the asset media files, the voice and music audio, and `project.json`. A replaced asset was consumed by Agent 03 without any error.
3. **Reviewer edits overwrite the agent's original output in place** (High). The original is lost. README says "earlier versions are never overwritten", and the planner even tells reviewers to edit files directly.
4. **Derived artifacts can drift from their source** (High). A storyboard edited during review is approved while `voice-script.txt` keeps the old narration. The voice-over would then no longer match the subtitles and storyboard.
5. **There is no path to a finished video in live mode** (High). The final stage always ends as `partial` and fails. Voice audio is a silent placeholder, and there is no manual handoff. Every live project ends up `failed` at the last stage.

**No finding met the Critical bar.** The revision check in `StateManager.save` limits the damage from the lock defect: concurrent writers mostly fail instead of silently corrupting state. The one exception is the review file, where a second decision can overwrite the first (H1).

Two major parts are **unverified in this environment**:
- **The Claude writer has never been called against the live API.** It is tested only with a fake client.
- **The Hammerspoon Lua bridge has never been executed**, because Hammerspoon is not installed. Only its Node client has been tested, against a mock server.

**Recommendation:** implement **Phase 1, persistence and integrity hardening**, first (section 10). It fixes the confirmed defects in the parts everything else relies on. It needs no external services, money or permissions, and can be fully verified offline.

---

## 2. Method and evidence

| Step | What was done | Result |
|---|---|---|
| Documentation | Read `README.md`, `CLAUDE.md`, `automation/README.md`, `.env.example`, all agent `system-prompt.md` files | Compared claims with code (section 7) |
| Code | Read every source file under `orchestrator/`, `agents/`, `services/`, `schemas/`, `shared/`, `automation/` and every test | Findings in section 6 |
| Type check | `corepack pnpm typecheck` | Pass, 0 errors |
| Tests | `corepack pnpm test` | 9 files, **67 passed**, 0 failed |
| Behaviour probes | Throwaway scripts in a temporary scratch folder outside the repo, importing the real modules against temporary project folders | Results below; nothing written to the repo |
| Git | `git status`, `git log` | Clean tree, 2 commits; code identical to the initial build |

Probe results (reproducible; see Appendix A):

| # | Probe | Observed |
|---|---|---|
| P1 | Lock file exists but is empty (the moment between `open("wx")` and `writeFile` in the owning process) | `acquireLock` **succeeds**, so two processes hold the lock |
| P2 | 16 processes call `acquireLock` concurrently, 15 trials. Even trials start with a stale lock (dead PID) | Stale trials: **2, 4, 3, 3, 4, 4, 2** simultaneous holders (7/7 broken). Fresh trials: 1 holder (correct) |
| P3 | Two concurrent `createProject` calls without `--id` in one process | Both pick `phamca_001`. One fails with the confusing "lock is already held by this process" |
| P4 | Approve agent-02, append bytes to an approved asset file, run agent-03 | agent-03 → `waiting_for_review`; **tamper not detected** |
| P5 | Edit `storyboard.json` narration during review, approve | Approved; `voice-script.txt` still has the old text; original storyboard not preserved anywhere |
| P6 | Edit `project.json` target duration after agent-01 ran, then approve | Approval refused. Validation depends on a mutable, unversioned file |
| P7 | Inspect `project.json` | Run mode (`live`/`stub`) is not recorded |

**Could not be verified here:** the live Claude API call (`services/ai/claude-client.ts`), any Lua in `automation/hammerspoon/`, `hs.httpserver:setInterface("localhost")` binding only to loopback, Hammerspoon's `package.path` resolving `require("phamca")`, and any CapCut behaviour beyond the installed bundle ID.

`~/Documents` carries iCloud Drive file-provider extended attributes (`com.apple.file-provider-domain-id … iCloudDriveFileProvider`, `com.apple.fileprovider.detached`). I could not determine whether this folder is currently being synced (see M11).

---

## 3. Implementation status (actual, not documented)

| Capability | Status | Evidence |
|---|---|---|
| State machine (`transitions.*`) | **Implemented, unit-tested** | `tests/state-machine.test.ts` |
| Atomic JSON writes, schema-validated writes | **Implemented, tested** | `tests/fs-utils.test.ts` |
| Project lock | **Implemented, defective under concurrency** | P1, P2 |
| Versioning, review files, checkpoints | **Implemented, tested** | `tests/workflow.test.ts` |
| Recovery (`resume`) | **Implemented, tested with simulated crashes only** (state edited by hand; no real process kill) | `tests/workflow.test.ts` |
| Output validation per stage | **Implemented, tested**; gaps listed in H2, H4 | |
| CLI (`orchestrator/src/index.ts`) | **Implemented, manually exercised, no automated tests** | |
| Agent 01 Claude writer | **Implemented, tested with fake AiClient only; never called against the API** | `tests/writer.test.ts` |
| Claude client (`claude-client.ts`) | **Implemented, untested** (no test touches it) | |
| Agent 02 local-inbox researcher | **Implemented, tested** | `tests/researcher.test.ts` |
| Pexels / Pixabay | **Pending** (interface only; throws `PENDING_INTEGRATION`) | `services/media/providers.ts` |
| TTS | **Placeholder** (silent WAV of estimated length); real provider **pending** | `services/tts/tts-provider.ts` |
| Agent 03 planner | **Implemented, tested (deterministic)**; feedback is recorded but not applied | `tests/planner.test.ts` |
| Hammerspoon Node client | **Implemented, tested against a mock bridge** | `tests/hammerspoon.test.ts` |
| Hammerspoon Lua bridge (ping, status, open, screenshot) | **Proof of concept, never executed** | Hammerspoon not installed |
| CapCut create / import / timeline / save / export | **Pending** (Lua returns `PENDING_INTEGRATION`) | `automation/hammerspoon/init.lua` |
| Stub mode (all stages) | **Implemented, tested**; used for offline end-to-end runs | |

---

## 4. Workflow trace (create → export)

| Step | Code path | Persistence | Gate / validation |
|---|---|---|---|
| `create` | `index.ts` → `WorkflowEngine.createProject` | scaffold dirs, attachments copied, `project.json`, `workflow-state.json` (rev 0), checkpoint | Zod `ProjectSchema`; existence check **outside** lock (M1) |
| run agent-01 | `runCurrentStage` → `executeStage` | `input/v1.json` → `output/v1/` + `versions/v1.meta.json` (running) → state `running` → agent → validate → meta `completed` → `review/v1.review.json` → state `waiting_for_review` | `isRunnable`, `startStage` requires all upstream `approved` |
| review | `review` → `applyReview` | approve: re-validate, `versions.lock` (hashes), review decided, state advanced | feedback required for reject/revise |
| run agent-02 | same; `resolveUpstream` → `verifyIntegrity(agent-01 vA)` | assets copied into content-addressed `agent-02/assets/<scene>/` (**not** in the version's hashed outputs, H2) | scenes covered, asset hashes checked at *this* stage only |
| run agent-03 | TTS (`audio/voice-<hash>.wav`, cached) + deterministic planner | plan in `output/vN/`; voice and music **outside** the version (H2) | assets/audio exist (not hashed) |
| run final | `CapCutExecutorAgent`: ping → open → poll → screenshot; 5 pending steps | `execution-report.json` (`partial`) | validator turns `partial` into **failed** (H5) |
| complete | approve final | `completed`, checkpoint | live mode never reaches here |

---

## 5. Requirement compliance

| # | Requirement | Verdict | Notes |
|---|---|---|---|
| 1 | Orchestrator is the single coordination authority | **Met** (convention-enforced) | Agents never receive the registry. They do receive full `ProjectPaths` and all services, and can write anywhere (M8). |
| 2 | Every stage waits for explicit approval | **Met** | `transitions.startStage` refuses unless all upstream stages are `approved`; tested. The CLI runs the next stage right after `approve` unless `--no-continue` (L5). |
| 3 | Downstream consumes the exact approved version | **Partially met** | `approvedVersion` plus hash check of the version's outputs. Dependencies (assets, audio, `project.json`) are not locked (H2, P4). |
| 4 | Approve / Revise / Reject / Retry are distinct | **Mostly met** | Semantics are defined in `transitions.applyDecision`. "Retry" is implicit (`run`/`resume` after `failed`) and undocumented as such. For the deterministic stages (agent-02, agent-03), revise and reject behave like retry because feedback is not applied (M3). |
| 5 | Versions and review history never overwritten | **Partially met** | Version dirs are never reused. But reviewer edits overwrite outputs in place (H3), and a concurrent decision can overwrite a review file (H1). |
| 6 | Crash recovery, checkpoints, locking, atomic writes | **Partially met** | Atomic writes are good; the lock is defective (H1); creation is not atomic (M1); recovery has gaps (M5). |
| 7 | Data contracts validated with Zod | **Mostly met** | Files, inputs and Hammerspoon responses are validated. `AgentResult` is not validated, and `WorkflowState` invariants are not encoded (M4, M8). |
| 8 | Deterministic work in TypeScript, not Claude | **Met** | Only Agent 01 calls Claude (1 call per run). Revise re-generates the full draft (M7). |
| 9 | Bridge is local, authenticated, verifies GUI results | **Partially met / unverified** | Loopback and token are implemented but never executed. Result verification is only "CapCut has a window" (M9, M10). |
| 10 | Clear status distinction | **Partially met** | README has a status table; some claims are inaccurate (section 7). Section 3 above is the corrected matrix. |
| 11 | No DB, dashboard, web UI, unnecessary dependencies | **Met** | Runtime deps: `@anthropic-ai/sdk`, `pino`, `zod`. Dev deps: `typescript`, `vitest`, `@types/node`. |

---

## 6. Findings

Severity scale follows the request: Critical, High, Medium, Low. **No Critical findings.**

### High

#### H1. Project lock can be acquired by multiple processes
- **Location:** `shared/utils/lock.ts:32` (`open(lockFile, "wx")` then a separate `writeFile`), `:49` (unreadable lock treated as stale), `:60` (`rm` of a lock believed stale), `:37` (`release` removes the file unconditionally).
- **Problem:** There are two races:
  - The lock file exists, still empty, before its owner writes the PID. A competitor reads it, fails to parse it, treats it as stale, deletes it and takes the lock (P1).
  - When a stale lock exists, several processes each decide it is stale. Each one removes whatever lock file is there at that moment, which may be a lock a peer has just created, and then creates its own (P2: 2–4 simultaneous holders in 7/7 trials).
- **Root cause:** Lock creation and lock content are not one atomic step. Stale takeover is check-then-act. `release()` doesn't check ownership.
- **Impact:** Stale locks are routine: Ctrl-C, crashes or a closed terminal leave one behind. Two commands then run concurrently on one project:
  - The state revision check makes one `save` fail, which prevents most state corruption.
  - But `ReviewManager.decide` (`review-manager.ts:72`) is read-modify-write. Two concurrent decisions can leave the **review file saying `reject` while state says `approved`**, which loses review history (requirement 5). That consequence follows from P2 and the code path; I did not reproduce it directly.
  - Orphan version directories with `running` metadata can also appear.
- **Recommendation:** Lock v2, with no new dependency:
  - **Atomic create:** write `{pid, hostname, nonce, acquiredAt, command}` to a temp file, then `link(temp, lock)`. Linking is atomic and fails if the lock exists, so the lock file is never empty.
  - **Stale test:** the lock is stale only if the hostname matches and the PID is dead.
  - **Takeover:** `rename(lock → lock.stale.<nonce>)`, then re-read the renamed file and confirm it is the one judged stale. If not, restore it and fail.
  - **Release:** delete only if the nonce matches.
  - **Defence in depth:** make `decide` compare-and-swap on the review file's hash.
  - **Recovery command:** add `phamca unlock` for false positives caused by PID reuse.

#### H2. Approved versions do not lock their dependencies
- **Location:**
  - `orchestrator/src/version-manager.ts:141` (`lock`) and `:149` (`verifyIntegrity`) hash only `meta.outputs`.
  - `agents/researcher/src/local-inbox-researcher.ts:128` declares only `asset-manifest.json` and `search-brief.md` as outputs.
  - `agents/editor/src/planner-agent.ts:95` lists the voice WAV only as a review file.
  - `orchestrator/src/output-validator.ts:127` (`validateAgent03`) checks audio and assets for **existence, not hash**.
  - `project.json` is never hashed.
- **Problem:** Media files, voice and music audio, and project requirements can change after approval without detection (P4, P6).
- **Root cause:** The version model knows only "files inside `output/vN/`". Shared stores (`agent-02/assets/`, `audio/`) and project-level inputs are outside it.
- **Impact:** This violates requirement 3. A render could use footage, audio or settings that were never reviewed. Replacing a file is easy in Finder, and also happens with iCloud eviction or re-download (M11).
- **Recommendation:**
  - Add `dependencies: FileRecord[]` to `VersionMeta`. Agents declare the files they reference: asset files, voice WAV, music file.
  - `lock()` and `verifyIntegrity()` cover outputs and dependencies.
  - Record the `project.json` sha256 in every `input/vN.json`. Refuse to run or approve when it differs from the hash recorded for the approved upstream versions, or treat a deliberate change through a future `phamca config` command as invalidating downstream stages (see reopen, M3).

#### H3. Reviewer edits destroy the agent's original output
- **Location:** `orchestrator/src/workflow-engine.ts:333-341` (approve re-validates and re-hashes edited files in place); `version-manager.ts:141` (`reviewerEdited` flag only); `planner-agent.ts:91` instructs users to "Edit editing-plan.json directly"; `README.md:38` claims "Earlier versions are never overwritten".
- **Problem:** Editing a file under `output/vN/` during review replaces what the agent produced. Only a boolean flag records that it happened (P5).
- **Root cause:** Human edits were modelled as a property of a version rather than as a new version.
- **Impact:** This loses data against requirement 5. The cause of a regression can't be traced (agent or human), there is no diff, and revise prompts are built from the edited file while claiming to be "version N".
- **Recommendation:**
  - **Target (Phase 2):** human edits become a new version with run mode `manual`. `phamca edit <id>` copies vN to vN+1 and marks vN's review `superseded`. The user edits vN+1, and `phamca submit <id>` validates it and puts it up for review. Completed version files are made read-only (`chmod a-w`).
  - **Interim (Phase 1):** on completion, snapshot outputs to `versions/vN.original/`, so nothing is lost before the full model lands.

#### H4. Derived artifacts can diverge from their source
- **Location:** `agents/writer/src/write-outputs.ts:77` derives `voice-script.txt` from storyboard narration only at generation time. `output-validator.ts:75` only compares estimated read time. `planner-agent.ts:44` caches voice by voice-script hash, not storyboard.
- **Problem:** If storyboard narration is edited, or a future patch-style revise changes it, the approved `voice-script.txt` (what TTS speaks) no longer matches the storyboard (where subtitles come from) (P5).
- **Root cause:** A derived file is stored and approved as if it were independent input. Nothing checks that it is still consistent.
- **Impact:** The narration audio would not match the subtitles and the reviewed script, so the video is wrong even though every step was approved.
- **Recommendation:**
  - Treat derived files as orchestrator-owned. Regenerate them deterministically from their source on submit and approve (`voiceScript(storyboard)`), and add a validator error if they differ.
  - Apply the same rule to any future derived files (for example, subtitles exported for CapCut).

#### H5. Live mode has no path to completion
- **Location:** `agents/editor/src/executor.ts:148` (`status: pocOk ? "partial" : "failed"`), `output-validator.ts:178` (`partial` → error), `.env.example` / `services/tts/tts-provider.ts` (silent placeholder by default).
- **Problem:** In live mode every project ends `failed` at the final stage. The only exit is `cancel`. A live project's editing plan is also timed against a silent placeholder whose length is a word-count estimate.
- **Root cause:** Automation is the only way to produce the final video. There is no human handoff for the voice or the export, even though the system is human-in-the-loop by design.
- **Impact:** The primary goal, a finished video, can't be reached. Real use would require hand-editing workflow state, which defeats every other guarantee.
- **Recommendation:** Add **manual handoff points** before investing in automation (Phase 4):
  - `phamca attach <id> voice <file.wav>`: a voice you recorded yourself or made with an external TTS.
  - `phamca attach <id> video <final.mp4>`: a video you exported manually from CapCut. Final stage, mode `manual`, verified for duration ±1 s of the plan and 1080×1920.

  Both create normal versions and go through normal review.

### Medium

#### M1. Project creation is not atomic
- **Location:** `workflow-engine.ts:125` (existence check), `:130-143` (scaffold and attachment copy), `:154` (lock taken only for the final writes).
- **Problem:**
  - Most work happens outside the lock.
  - Auto-generated IDs race (P3, with a confusing error).
  - Across processes, the second creator can overwrite `project.json` and attachments, then fail at `state.create()`, leaving the first project's definition corrupted.
  - A crash after `project.json` and before `workflow-state.json` leaves a project that every command rejects ("No workflow state") and that `create` says already exists.
- **Recommendation:** Build the project in `projects/.staging/<id>-<nonce>/`, then `rename` it to `projects/<id>`. The rename fails if the target exists, so the next ID is tried. Clean up stale staging dirs on startup. Recovery should report half-created projects.

#### M2. Run mode is not part of the project; placeholders can be approved in live mode
- **Location:** `shared/utils/config.ts:10` (global `PHAMCA_MODE`), `output-validator.ts:124` (stub assets are a *warning*), `planner-agent.ts` (placeholder voice is a warning).
- **Impact:** A project can mix stub and live stages. Placeholder images or silent audio can be approved and flow into a real render.
- **Recommendation:** Record `mode` in `project.json` at creation and refuse commands whose mode differs. In live projects, `provider: "stub"` assets and placeholder voice are validation **errors**.

#### M3. Workflow is forward-only
- **Problem:**
  - An approved stage can't be reopened. If you find at agent-03 that the script must change, the only option is a new project, which repeats all the token and asset work.
  - You can't approve an earlier version (for example, choosing v1 after a worse v2).
  - Revise and reject for deterministic stages don't apply feedback.
- **Recommendation:**
  - Add `phamca reopen <id> <stage> --feedback "..."`, implemented as a pure transition:
    - the target stage becomes `rejected`, with a pending revise request;
    - all downstream stages reset to `pending`, with `approvedVersion` cleared but their versions kept;
    - a `stage_reopened` checkpoint is recorded.
  - Defer `review approve --version N` until someone asks for it.
  - Document that for agent-02 and agent-03, "revise" currently means "re-run after you change inputs or edit".

#### M4. Workflow-state invariants are not encoded
- **Location:** `schemas/workflow-state.schema.ts:39`.
- **Problem:** The schema accepts impossible states: two stages `running`, `approvedVersion > version`, `currentStage` null while not completed, an approved stage after a pending one. A hand-edited or partially written state passes `load()`.
- **Recommendation:** Add a `superRefine` that checks these invariants, plus unit tests that feed it invalid states.

#### M5. Recovery gaps
- **Location:** `workflow-engine.ts:248-249` (version dir and meta created before `startStage` is saved), `:386` (recovery handles only the stage the state points at), `:219` (message when a stage is stuck `running`).
- **Problems:**
  - A crash between creating the version and saving state leaves an orphan `vN` with meta `running` that nothing ever marks abandoned.
  - Token usage spent before an interruption is lost from accounting.
  - `run` on a crashed project says "Nothing to run: agent-01 is running" without suggesting `resume`.
  - No `unlock` for PID-reuse false positives.
- **Recommendation:** Recovery scans every stage's version metas for `running` entries that the state doesn't reference and marks them `abandoned`. Persist token usage to the version meta as soon as the agent returns. Improve the CLI hints, and add `unlock` and `doctor`.

#### M6. Claude client robustness (unverified)
- **Location:** `services/ai/claude-client.ts:51` (non-streaming, `max_tokens: 16000`).
- **Problems:**
  - Adaptive thinking tokens count against `max_tokens`. A long Vietnamese script plus storyboard plus thinking can hit the limit, which is already handled as an error but wastes a paid call.
  - No per-request timeout is configured, so the SDK default applies (up to minutes, with retries) while the project lock is held.
  - Nothing tests the client's mapping of usage, refusals or errors.
- **Recommendation:** Use the SDK's streaming call with `finalMessage()` and a higher `max_tokens`. Set an explicit timeout. Inject an SDK stub in tests to cover usage mapping, the `refusal` and `max_tokens` stop reasons, and error classes. Run a live smoke test in Phase 3, with your cost approval.

#### M7. Token efficiency of revisions
- **Location:** `agents/writer/src/claude-writer.ts` (revise sends previous outputs and asks for the **entire** draft again); `claude-client.ts:54` (`cache_control` on a ~2.3 KB system prompt).
- **Problems:**
  - Each revise costs a full generation in output tokens, even for a one-sentence change.
  - The system prompt is probably below the minimum cacheable prefix length for Opus-class models, so the "cached" claim in `CLAUDE.md:40,82` is likely ineffective. This is unverified; it needs `usage.cache_read_input_tokens` from a live run.
- **Recommendation:**
  - Revise mode returns a **patch**: only the changed scenes or sections, merged deterministically in TypeScript, with untouched scenes kept byte-identical.
  - Measure caching in Phase 3, then either keep it (for example, by caching a larger stable prefix) or remove the claim.

#### M8. Agent boundaries are enforced by convention only
- **Location:** `shared/types/agent.ts` (agents receive full `ProjectPaths` and all `Services`); `agent-runner.ts` checks only reported outputs; `local-inbox-researcher.ts:64` calls `remote.search(...)` only to trigger a pending error.
- **Recommendation:**
  - Validate `AgentResult` with Zod.
  - Give each agent a narrowed workspace: its `outputDir`, the stores it owns, and read-only upstream directories.
  - Give each stage only the services it needs.
  - Replace the search-to-throw hack with an explicit provider check.

#### M9. Hammerspoon bridge: unverified and lightly hardened
- **Location:** `automation/hammerspoon/init.lua:107` (`setInterface("localhost")`, unverified), `:79` (plain `~=` token comparison), `automation/hammerspoon/actions/screenshot.lua:13` (any absolute `.png` path is writable).
- **Problems:**
  - The Lua has never run.
  - Loopback-only binding and module resolution are unconfirmed.
  - An authenticated caller can write a PNG anywhere the Hammerspoon user can write.
  - There is no protocol-version handshake.
- **Recommendation:**
  - Verify on a machine with Hammerspoon (Phase 3).
  - Restrict screenshot output to a configured root, such as the projects directory.
  - Add `protocolVersion` to the `ping` response and check it in Node.
  - Use a constant-time comparison. This is minor, since the bridge is local only.

#### M10. No design for verifying CapCut results
- **Location:** `agents/editor/src/executor.ts` (readiness is `windows.length > 0`); `ExecutionReportSchema` has no evidence fields.
- **Problem:** Requirement 9 asks that GUI operations be verified. Today nothing beyond "a window exists" is checked, and there is no contract for how future commands prove they succeeded.
- **Recommendation:** Every automation command returns **evidence** that Node verifies independently, preferably from the filesystem:
  - the draft folder exists;
  - imported file count matches;
  - the exported MP4 exists with duration and size matching the plan (parse the MP4 `mvhd` and `tkhd` boxes).

  Take screenshots only on failure. Claude is used only to triage failures, one screenshot per decision.

#### M11. Projects may live in an iCloud-managed folder
- **Evidence:** iCloud file-provider attributes on `~/Documents` (the repo is at `~/Documents/Code/pham-ca-ai`). Current sync status unknown.
- **Impact if synced:**
  - "Optimize Mac Storage" can evict media files.
  - Sync conflicts can create `workflow-state 2.json`.
  - Lock and rename guarantees don't extend across devices.
- **Recommendation:** Default `PHAMCA_PROJECTS_DIR` to a non-synced location (for example `~/PhamCaProjects`). Have `doctor` warn when the projects directory is iCloud-managed, and document this.

#### M12. Media inspection memory and accuracy
- **Location:** `services/media/media-inspector.ts:94` (reads up to 512 MB into memory), `:78` (first `"mvhd"` byte match anywhere, which can match inside media data).
- **Recommendation:** Walk MP4 boxes by header (seek, don't read the whole file), and add `tkhd` dimensions. Phase 4 needs this anyway for export verification.

#### M13. Test gaps
- The CLI has no tests: argument parsing, exit codes, auto-continue.
- The Claude client has no tests.
- No cross-process lock test (P2 shows why one is needed).
- No real-kill crash test: spawn a run, `SIGKILL` it, then `resume`.
- No createProject-with-attachments test.
- Nothing checks that agents can't write outside their workspace.
- No Lua linting or tests.

### Low

| # | Location | Finding | Recommendation |
|---|---|---|---|
| L1 | `shared/utils/logger.ts:14` `createLogger`, `shared/utils/fs-json.ts:129` `listFilesRecursive`, `shared/utils/index.ts` and `shared/types/index.ts` barrels (0 importers), `paths.ts:78` `capcutProjectDir` (created, never used), `MediaSearchProvider.download` | Dead or unused code | Remove, or keep only where Phase 5/6 will use it |
| L2 | `README.md`, `CLAUDE.md` | Inaccurate claims (section 7) | Correct in Phase 1 |
| L3 | `shared/utils/fs-json.ts:51` | No directory fsync after rename; orphan `.tmp` files after crashes are never cleaned | fsync the parent dir; clean `.*.tmp` older than 1 h during recovery |
| L4 | `agents/editor/src/executor.ts:70` | Absolute screenshot path stored in `steps[].data`, against the relative-path rule | Strip or relativise bridge data before saving |
| L5 | `orchestrator/src/index.ts:204`, `workflow-engine.ts:144` | `approve` auto-runs the next stage even when that is desktop automation. Bad numeric flags surface as a raw `ZodError` with a stack trace. `history` on an unknown project prints nothing. Default `hs screenshot` dir is `projects/_screenshots` | Don't auto-continue into the `final` stage; map ZodError to `ValidationError`; validate IDs in `history`; write screenshots under the scratch/logs dir |
| L6 | `agents/editor/src/planner.ts:116` | Subtitle fragments shorter than 0.2 s are dropped silently; crossfade "duration" has no defined overlap semantics | Merge short fragments into neighbours; define transition overlap when the CapCut contract exists |
| L7 | `schemas/common.schema.ts:5` | `schemaVersion: literal(1)` with no migration path | Add a `migrate(raw)` step in `readJson` for state, project and meta before validation |
| L8 | `schemas/research.schema.ts:20`, `local-inbox-researcher.ts:85` | `selectedSections` IDs not checked for uniqueness; a malformed `.source.json` sidecar fails the stage with a generic error | Add `checkUnique`; wrap sidecar parse errors with file context |
| L9 | `pnpm-workspace.yaml` | `packages: ["."]` is unusual for a single package | Keep (the spec requires the file); comment is sufficient |

---

## 7. Documentation versus implementation

| Document | Claim | Actual | Update |
|---|---|---|---|
| `README.md:38` | "Earlier versions are never overwritten" | Reviewer edits overwrite in place (H3) | State the current behaviour until Phase 2 fixes it |
| `CLAUDE.md:40, :82` | System prompt is cached | `cache_control` is sent, but the prompt is probably too short to cache; unverified (M7) | "Caching requested; effectiveness unverified" |
| `CLAUDE.md` rule 3 | Agents only write inside their dirs | Convention only (M8) | Mark as "not enforced yet" |
| `CLAUDE.md` rule 5 / `README` | Approved versions hash-verified before downstream use | Outputs only, not dependencies (H2) | Say exactly what is locked |
| `README` status table | Recovery "implemented and tested" | Tested only with hand-simulated crashes; the lock is defective under concurrency | Add the caveat |
| `README` workflow | Implies the full flow works live | Live projects can't complete (H5) | Add a "Live mode limitations" section |
| `automation/README.md` | Loopback-only binding | Unverified (M9) | Mark as "intended, unverified" |
| `README` install | `PHAMCA_PROJECTS_DIR=projects` default | Possibly inside an iCloud-managed folder | Add the warning (M11) |

---

## 8. Target architecture

The goal is to keep the current modular monolith. No new runtime dependencies and no new layers are needed. Changes are concentrated in the persistence kernel, the version model and the CLI surface.

```
                         ┌──────────────────────────────────────────────┐
  user (terminal) ─────► │ CLI  (orchestrator/src/index.ts)             │
                         │ create · status · run/retry · review ·       │
                         │ edit/submit · reopen · attach · resume ·     │
                         │ cancel · history · unlock · doctor · hs      │
                         └──────────────┬───────────────────────────────┘
                                        ▼
  ┌───────────────────────────────────────────────────────────────────────────┐
  │ ORCHESTRATOR (single authority)                                           │
  │  workflow-engine    : run current stage, review, reopen, recover          │
  │  state-manager      : pure transitions + invariant-checked state, CAS save│
  │  version-manager    : immutable version bundles (outputs + dependencies)  │
  │  review-manager     : review files, CAS decisions                         │
  │  checkpoint-manager : append-only journal                                 │
  │  output-validator   : per-stage contracts, derived-artifact consistency,  │
  │                       live-mode placeholder gating, media verification    │
  │  agent-runner       : narrowed workspace, AgentResult validated by Zod    │
  └──────┬───────────────────────────────┬────────────────────────────────────┘
         ▼                               ▼
  ┌──────────────┐               ┌──────────────────────────────────────────┐
  │ PERSISTENCE  │               │ AGENTS (no knowledge of workflow state)  │
  │ KERNEL       │               │  01 writer    : Claude (1 call; patch    │
  │ lock v2      │               │                 revise)                  │
  │ atomic IO    │               │  02 researcher: local inbox → providers  │
  │ staging +    │               │  03 planner   : deterministic (+ AI patch│
  │  rename      │               │                 later)                   │
  │ integrity    │               │  03 executor  : bridge commands + evidence│
  │ migrations   │               └──────┬───────────────────────────────────┘
  └──────────────┘                      ▼
                         ┌──────────────────────────────────────────┐
                         │ SERVICES  ai · tts · media · automation  │
                         └──────┬───────────────────────────────────┘
                                ▼  HTTP 127.0.0.1 + token + protocolVersion
                         ┌──────────────────────────────────────────┐
                         │ Hammerspoon bridge (Lua) ──► CapCut       │
                         └──────────────────────────────────────────┘
```

### 8.1 Core concepts

**Version bundle (immutable)** = `input/vN.json` + `output/vN/` + `versions/vN.meta.json`. The meta holds:
- `outputs` (hashed);
- `dependencies` (hashed files outside `output/vN/`: assets, audio, `project.json`);
- `mode`;
- `previousVersion`;
- `status`;
- `tokenUsage`.

Once completed, output files are read-only. Approval locks the bundle, and downstream stages verify the whole bundle before running.

**Run modes:**

| Mode | Meaning |
|---|---|
| `initial` | First run of a stage |
| `regenerate` | Rerun after reject |
| `revise` | Targeted change after revise |
| `manual` | Human-produced version (edit, attach) |

**Decision semantics:**

| Action | Allowed when | Effect | New version? |
|---|---|---|---|
| **approve** | stage `waiting_for_review` | re-validate → lock bundle → advance | no |
| **revise** `--feedback` | `waiting_for_review` | pending request `revise` on base vN → same agent, targeted change | yes (on run) |
| **reject** `--feedback` | `waiting_for_review` | pending request `regenerate` → same agent, fresh take | yes (on run) |
| **retry** (`run`/`retry`) | stage `failed` | rerun with the *same* pending request | yes |
| **edit / submit** | `waiting_for_review` | vN → vN+1 (`manual`), vN review `superseded` | yes |
| **reopen** `<stage>` | any later point, not completed/cancelled | stage → revise request; downstream reset to `pending`, history kept | yes (on run) |
| **attach** voice/video | agent-03 / final current | manual version from a user file, verified | yes |

**Project mode** (`live` | `stub`) is fixed in `project.json`. In live projects, placeholder content is invalid.

**Handoff-first automation.** Each automatable step has a manual route that produces the same contract (attach voice, attach exported video). Automation replaces handoffs one at a time, and each automated step must produce verifiable evidence.

**CapCut automation contract.** Each bridge command `{command, args}` returns `{ok, evidence}`. Node verifies the evidence against the filesystem (draft folder, imported files, exported MP4 duration and dimensions) and does not trust "ok" by itself. A screenshot is taken only on failure. Claude is used only for exception triage.

### 8.2 Target state machine

```
            run              (agent ok + valid)
 pending ─────────► running ───────────────────► waiting_for_review
 rejected ────────►    │                           │  │   │   │
 failed ──(retry)─►    │ error / invalid           │  │   │   └─ edit ─► (vN+1 manual) ─ submit ─► waiting_for_review
                       ▼                           │  │   └─ reject/revise ─► rejected (pending request)
                    failed                         │  └─ approve (last stage) ─► project completed
                                                   └─ approve ─► approved ─► next stage pending
 approved ── reopen ─► rejected (revise request); all downstream ─► pending (approvals cleared, versions kept)
```

---

## 9. Implementation status after the roadmap (target)

| Capability | Phase | Target status |
|---|---|---|
| Lock v2, atomic create, dependency locking, invariants, mode in project | 1 | Implemented and tested (including cross-process and kill tests) |
| Manual versions, reopen, retry, derived-artifact consistency, `doctor`/`unlock` | 2 | Implemented and tested |
| Claude writer, Hammerspoon proof of concept | 3 | Verified on the real machine, with evidence recorded |
| Manual voice and video handoff, MP4 verification | 4 | Live projects can reach `completed` |
| CapCut automation (create, import, export, then timeline) | 5 | Each command implemented with evidence verification |
| Stock providers, real TTS, AI plan patches, writer patch-revise | 6 | Implemented behind the existing interfaces |

---

## 10. Implementation roadmap

Ordering rule: correctness and reliability first, then verifying what exists, then the shortest path to a finished video, then automation, then new content sources.

### Phase 1 – Persistence and integrity hardening *(recommended first)*

**Objectives**
- Make the guarantees the docs already promise actually hold.
- Fix H1, H2, H3 (interim), M1, M2, M4 and M5, plus the documentation corrections.

**Required changes**
1. **Lock v2** (`shared/utils/lock.ts`): implement the scheme in H1 (link-based create, nonce, verified stale takeover, ownership-checked release). Add an `unlock` helper for when the PID is dead or `--force` is confirmed.
2. **CAS on review decisions** (`orchestrator/src/review-manager.ts`): `decide` refuses if the file hash changed since `assertDecidable`.
3. **Atomic project creation** (`workflow-engine.ts` `createProject`, `shared/utils/paths.ts`): build in `projects/.staging/`, rename into place, retry auto IDs, clean up stale staging dirs.
4. **Dependency locking:**
   - `schemas/version.schema.ts`: add `dependencies`.
   - `shared/types/agent.ts`: `AgentResult.dependencies`.
   - Researcher declares asset files; planner declares voice and music.
   - `version-manager.ts` `lock`/`verifyIntegrity` cover dependencies.
   - `input/vN.json` records the `project.json` hash, and runs and approvals refuse on mismatch.
5. **Preserve originals (interim):** on `complete`, copy outputs to `versions/vN.original/` (`version-manager.ts`).
6. **Recovery gaps** (`workflow-engine.ts` `recover`): abandon orphan `running` metas, persist token usage early, add a CLI hint to run `resume` when a stage is stuck `running`.
7. **State invariants:** `superRefine` in `schemas/workflow-state.schema.ts`.
8. **Project mode:** `mode` in `schemas/project.schema.ts`. Engine refuses a mismatched `PHAMCA_MODE`. Live-mode validators turn stub assets and placeholder voice into errors (`output-validator.ts`).
9. **Docs:** correct the items in section 7.

**Affected files:** `shared/utils/lock.ts`, `shared/utils/paths.ts`, `orchestrator/src/{workflow-engine,version-manager,review-manager,output-validator,index}.ts`, `schemas/{version,workflow-state,project}.schema.ts`, `shared/types/agent.ts`, `agents/researcher/src/local-inbox-researcher.ts`, `agents/editor/src/planner-agent.ts`, `README.md`, `CLAUDE.md`, tests.

**Dependencies:** none.

**Deliverables:** code, tests, updated docs, and a short changelog in the commit message.

**Acceptance criteria**
- Cross-process stress test: 50 trials × 16 processes, with and without a stale lock and with an empty lock file. **0** double holds.
- Tampering with any approved output **or dependency** (asset, voice, music, `project.json`) blocks the next run with a message naming the file.
- An interrupted create (killed at each step) leaves either no project or a complete one, never a half project.
- An agent's original outputs are recoverable after a reviewer edit.
- Invalid `workflow-state.json` combinations are rejected on load.
- A live project refuses stub assets and placeholder voice at approval; a stub project still runs end to end.
- `tsc` is clean and all existing tests pass.

**Required tests**
- Lock: empty-file holder, stale takeover race (multi-process via `child_process.fork`), release-ownership, PID-reuse path.
- Review CAS: concurrent decisions → exactly one succeeds, and file and state agree.
- Create: concurrent auto-ID creates across processes, plus a crash at each step simulated by an injected failure hook.
- Integrity: tamper outputs, asset, voice, music, `project.json`.
- Recovery: real `SIGKILL` of a child process during a stub run → `resume` → consistent state; orphan meta abandoned.
- Schema invariants: table-driven invalid states.
- Mode: mismatch refusal; live placeholder gating.

### Phase 2 – Complete the review model

**Objectives:** human edits become versions; workflow can move backward safely; semantics are explicit (H3 final, H4, M3, M5 CLI items).

**Required changes**
1. `phamca edit <id>` and `phamca submit <id>`: new run mode `manual`. vN's review becomes `superseded` (extend `ReviewSchema.status`). Completed outputs become `chmod a-w`. Remove the interim `.original` snapshot and the planner's "edit in place" advice.
2. **Derived-artifact consistency:** orchestrator regenerates `voice-script.txt` from the storyboard on submit and approve, and the validator errors on mismatch.
3. **`phamca reopen <id> <stage> --feedback`:** pure `transitions.reopen`, checkpoint `stage_reopened`, downstream reset with versions kept.
4. **`phamca retry <id>`:** allowed only when `failed`. Document the semantics table from section 8.1 in the README.
5. **`phamca doctor`:** Node, credentials present, projects dir writable and not iCloud-managed, bridge reachable and token OK, CapCut installed. Plus **`phamca unlock`**.

**Affected files:** `orchestrator/src/{state-manager,workflow-engine,review-manager,version-manager,output-validator,index}.ts`, `schemas/{review,workflow-state,version}.schema.ts`, `shared/constants/index.ts`, `agents/writer/src/write-outputs.ts` (export the derivation), `agents/editor/src/planner-agent.ts`, docs.

**Dependencies:** Phase 1 (dependency locking and immutability).

**Acceptance criteria**
- Editing never modifies an existing version. vN, vN+1 and the superseded review are all present afterwards.
- After any storyboard edit, the approved `voice-script.txt` equals `voiceScript(storyboard)`.
- `reopen agent-01` from agent-03 → agent-01 re-runs as revise. agent-02 and agent-03 return to `pending` with their old versions still on disk. A forward run consumes the new approvals only.
- `retry` refuses when the stage is not `failed`.
- `doctor` exits non-zero with an actionable message for each failing check.

**Required tests:** transition tests for `reopen`, `manual`, `superseded`; edit/submit integration; derived-artifact mismatch; CLI tests for `retry`, `reopen`, `doctor` (spawned process, exit codes).

### Phase 3 – Verify existing integrations on the real machine

**Objectives:** turn "written but unverified" into "verified"; harden the Claude client and the bridge (M6, M9, part of M7).

**Required changes**
1. **Claude client:** streaming with `finalMessage()`, higher `max_tokens`, explicit timeout. Add an SDK-stub test suite.
2. **Live smoke test of Agent 01** (1–3 runs). Show the estimated cost first; **requires your explicit approval**. Record usage including `cache_read_input_tokens`, then decide whether to keep or restructure caching.
3. **Hammerspoon proof of concept on this Mac:** you install Hammerspoon and grant Accessibility and Screen Recording. Then run `install-hammerspoon.sh` and the four `hs` commands. Fix any Lua issues, add `protocolVersion`, restrict the screenshot root, use a constant-time token comparison.
4. Record the evidence (commands, versions, outputs) in a short verification section of `automation/README.md` and the status table.

**Affected files:** `services/ai/claude-client.ts`, `agents/writer/src/claude-writer.ts`, `automation/hammerspoon/*.lua`, `services/automation/hammerspoon-client.ts`, tests, docs.

**Dependencies:** Phase 1. Independent of Phase 2 (can run in parallel).

**Acceptance criteria**
- A live Agent 01 run produces a valid version, and the token usage is recorded in state.
- `hs ping`, `status`, `open-capcut` and `screenshot` succeed on this Mac.
- A request with a bad token gets a 401.
- The bridge is unreachable from a non-loopback address, verified with `lsof -iTCP:8787` showing `127.0.0.1` only.

**Required tests:** Claude client stub tests (usage mapping, `refusal`, `max_tokens`, auth and rate-limit errors, timeout); Node protocol-version mismatch test; a manual verification checklist for the Lua side.

### Phase 4 – End-to-end live path through manual handoffs

**Objectives:** a live project can reach `completed` (H5, M12).

**Required changes**
1. `phamca attach <id> voice <file.wav>`: manual voice used by agent-03 instead of the placeholder. WAV duration is read deterministically.
2. `phamca attach <id> video <final.mp4>`: final stage, version mode `manual`. `ExecutionReport` gains `mode: "manual"` and evidence.
3. MP4 verification by box walk (`mvhd` duration, `tkhd` width and height, seek-based). Final validator: duration within ±1 s of the plan, 1080×1920, non-empty.

**Affected files:** `orchestrator/src/{index,workflow-engine,output-validator}.ts`, `schemas/execution-report.schema.ts`, `services/media/media-inspector.ts`, `services/tts/*`, `agents/editor/src/planner-agent.ts`.

**Dependencies:** Phases 1 and 2 (`manual` mode).

**Acceptance criteria:** a live project with locally supplied media, a recorded voice and a manually exported MP4 reaches `completed`, and a mismatched MP4 (wrong duration or orientation) is rejected with a clear error.

**Required tests:** synthetic MP4 box fixtures (v0 and v1 `mvhd`, `tkhd`), a large-file test without full reads, attach-voice and attach-video integration tests.

### Phase 5 – CapCut automation, one verified command at a time

**Objectives:** replace the manual handoffs with automation, keeping requirement 9's verification (M10).

**Required changes**
0. **Time-boxed spike, with no production code:** on this Mac, document the CapCut version, where drafts are stored, how import and export dialogs behave, and whether draft files are readable or writable. Decide per command between GUI automation and filesystem-based approaches. **Do not assume** that the draft format is stable or documented.
1. `create_project` → evidence: the draft folder appears.
2. `import_assets` (grouped, one command) → evidence: media count in the draft or UI.
3. `export_video` → evidence: the MP4 file, verified with the Phase 4 checks.
4. `execute_editing_plan` (timeline): the hardest step, last. It may stay a manual handoff if the spike shows it is fragile.
5. Screenshot on failure only. Optional Claude triage using `agents/editor/system-prompt.md`, one screenshot per decision.

**Dependencies:** Phase 3 (bridge verified) and Phase 4 (verification functions, manual fallback).

**Acceptance criteria:** each command is marked implemented only after it passes on this Mac three times in a row with evidence verified. Any failure leaves a screenshot and a `failed` step, never a false `ok`.

**Required tests:** Node-side tests with a scripted bridge, covering evidence mismatches. A manual run log per command.

### Phase 6 – Content providers and token optimisation

**Objectives:** remove the remaining placeholders; reduce tokens where measurements from Phase 3 justify it (M7).

**Required changes:**
- Pexels and Pixabay providers (search, download, license recording; needs API keys).
- A real TTS provider behind `TtsProvider` (provider choice is yours).
- Writer patch-style revise.
- Optional AI plan-patch for agent-03.

**Dependencies:** Phase 1 (dependencies locking for downloaded assets) and Phase 3 (measured token baseline).

**Acceptance criteria:**
- Licenses are recorded for every downloaded asset.
- A revise that changes one scene leaves all other scenes byte-identical.
- Output tokens for that revise are less than 40% of a full generation, measured.

### Phase 7 – Cleanup (any time, low risk)

L1, L3, L4, L6, L7 and L8: dead code, directory fsync, tmp cleanup, relative paths in reports, subtitle merging, the schema migration hook, uniqueness checks.

---

## 11. Keep, refactor, add, remove

### Keep (works; preserve as is)

| Component | Reason |
|---|---|
| `state-manager.ts` `transitions.*` (pure) + revision-checked `save` | Correct, simple, well tested; the CAS already contains concurrency damage |
| `fs-json.ts` atomic and validated writes | Correct temp+fsync+rename; used consistently |
| `schemas/*` contracts (storyboard, manifest, editing plan, review, report) | Strong invariants (unique IDs, contiguous timeline, relative paths) |
| Version-per-run directories, `input/vN.json` records, checkpoint journal | Right model; extend rather than replace |
| `agent-runner.ts`, `StageAgent` contract, `agents/index.ts` registry | Clean seam between the orchestrator and agents |
| Deterministic planner (`planner.ts`) and writer derivation (`write-outputs.ts`) | Core of the low-token design |
| Stub mode for every stage | Offline end-to-end testing at no cost |
| `HammerspoonClient` (loopback-only, token, Zod-validated responses) | Correct design; keep while verifying the Lua side |
| Media inspector magic-byte checks; content-addressed asset store | Good validation and deduplication |

### Refactor

| Component | Change | Why |
|---|---|---|
| `lock.ts` | Lock v2 | H1 (reproduced) |
| `createProject` | Staging + rename | M1 |
| `version-manager.ts` | Dependencies, read-only outputs, (interim) originals | H2, H3 |
| `review-manager.ts` | CAS decide, `superseded` status | H1, H3 |
| `output-validator.ts` | Hash dependencies, derived consistency, live gating, MP4 verification | H2, H4, M2, H5 |
| `workflow-state.schema.ts` | Invariants | M4 |
| `workflow-engine.ts` recovery | Orphans, token persistence, hints | M5 |
| `claude-client.ts` | Streaming, timeout, tests | M6 |
| `claude-writer.ts` revise | Patch output | M7 |
| Agent context | Narrowed workspace, Zod `AgentResult` | M8 |
| Lua bridge | Screenshot root, protocol version, constant-time compare | M9 |
| `executor.ts` / report schema | Evidence-based verification | M10 |
| `media-inspector.ts` | Seek-based box walk, `tkhd` | M12 |
| CLI | No auto-continue into `final`; error mapping | L5 |

### Add

| Component | Phase | Why |
|---|---|---|
| `edit` / `submit` (manual versions) | 2 | H3 |
| `reopen` | 2 | M3 |
| `retry`, `doctor`, `unlock` | 2 (unlock helper in 1) | M5, M11 |
| Project `mode` | 1 | M2 |
| `attach voice` / `attach video` handoffs | 4 | H5 |
| Cross-process and kill tests, CLI tests, Claude client tests | 1–3 | M13 |
| Schema migration hook | 7 | L7 |

### Remove

| Component | Why |
|---|---|
| Unused `createLogger`, `listFilesRecursive`, unused barrels (`shared/utils/index.ts`, `shared/types/index.ts`) | Dead code (L1). Keep the barrels only if Phase 2 adopts them as the public import surface. |
| `capcutProjectDir` scaffold (until Phase 5 uses it) | Empty folder implies a feature that doesn't exist |
| `remote.search(...)` used only to throw (`local-inbox-researcher.ts:64`) | Replace with an explicit check (M8) |
| Planner warning telling users to edit `editing-plan.json` in place (`planner-agent.ts:91`) | Contradicts immutability once Phase 2 lands |
| Interim `versions/vN.original/` snapshot (after Phase 2) | Superseded by manual versions |
| Inaccurate doc claims (section 7) | Truthful status (requirement 10) |

Nothing should be removed wholesale. No module is fundamentally misdesigned.

---

## 12. First phase to implement: Phase 1

**Why Phase 1 first:**
1. **It fixes confirmed defects, not hypothetical ones.** H1 and H2 were reproduced against the current code (P1, P2, P4), and H3 and H4 were demonstrated (P5). These break the core promises: one writer at a time, exact approved inputs, no lost versions.
2. **Everything later depends on it.** Manual versions (Phase 2), attach handoffs (Phase 4) and CapCut evidence (Phase 5) all build on dependency locking, immutability and a trustworthy lock. Building them first would mean rework.
3. **It is cheap and fully verifiable here.** No API spend, no macOS permissions, no Hammerspoon install, no new dependencies. Acceptance is automated tests, including cross-process and kill tests.
4. **It is contained.** It touches the persistence kernel, the version and review managers, validators and three schemas. Agents change only to declare dependencies.

Two items in this roadmap need your resources or decisions before they can run:
- **Phase 3:** approval of the Claude API cost for the live smoke test, and installing and permitting Hammerspoon.
- **Phase 6:** choosing a TTS provider and providing Pexels/Pixabay keys.

Per your instruction, **implementation stops here** until you approve a phase.

---

## Appendix A – Reproducing the probes

The probes were throwaway TypeScript scripts run with `node` (native type stripping) from a temporary folder outside the repository. They import the repository modules by absolute path and use `os.tmpdir()` project directories. Nothing was written to the repository.

- **P1:** create an empty file at a lock path, then call `acquireLock(path)`. It resolves; the expected behaviour is to refuse.
- **P2:** script `lock-race.ts`: `acquireLock` → log `start pid t` → sleep 300 ms → log `end` → release. Launch 16 copies concurrently, 15 trials, pre-seeding a lock with PID 99999999 on even trials. Compute the maximum overlap of start/end intervals.
- **P3–P7:** a `WorkflowEngine` with `createAgentRegistry("stub")` and a silent logger:
  - P3: two concurrent `createProject` calls without an ID.
  - P4: approve agent-01 and agent-02, append bytes to `assets[0]`, run agent-03.
  - P5: edit `scenes[0].narration` in `storyboard.json` during review, approve, read `voice-script.txt`.
  - P6: change `requirements.targetDuration` in `project.json`, then approve.
  - P7: read `project.json` keys.

These probes are good candidates to become the Phase 1 regression tests.
