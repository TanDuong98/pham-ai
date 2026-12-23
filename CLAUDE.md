# CLAUDE.md – Pham Ca AI

Local-first, human-in-the-loop video production for the Pham Ca TikTok channel.
TypeScript (strict, ESM) on Node ≥ 22.18, run directly via Node's type
stripping (no build step). pnpm. Zod, Pino, Vitest. **No database**.

## Commands

```bash
corepack pnpm install          # or `pnpm install` after `corepack enable`
pnpm typecheck                 # tsc --noEmit
pnpm test                      # vitest run
pnpm test:stress               # 16-process x 50-trial lock race (~2 min)
pnpm phamca <cmd>              # CLI (loads .env if present); see README
PHAMCA_MODE=stub pnpm phamca create --song "..." --artist "..."   # offline end-to-end
```

## Hard rules

1. **The filesystem is the single source of truth.** No SQLite/Postgres/Mongo/
   Redis/ORMs/queues/Docker. State = `projects/<id>/workflow-state.json`.
2. **All JSON writes are atomic and validated**: use `writeValidatedJson` /
   `writeJsonAtomic` from `shared/utils/fs-json.ts`. Never `fs.writeFile` a
   state, review, meta or contract file directly.
3. **Only the orchestrator advances the workflow.** Agents never call other
   agents, never read/write workflow state, and only write inside
   `ctx.outputDir` (plus the shared stores they own: `agent-02/assets/`,
   `audio/`, `logs/screenshots/`).
4. **Never auto-advance past a review gate.** A stage starts only when every
   earlier stage is `approved` (enforced in `transitions.startStage`).
5. **Versions are immutable.** Each run → new `output/vN`. Never reuse, overwrite
   or delete a version dir. Approved versions are `locked` and hash-verified
   (`VersionManager.verifyIntegrity`) before downstream use.
6. **Paths in JSON are project-relative POSIX** (`ProjectPaths.rel/abs`).
7. **Zod schemas in `schemas/` are the contracts.** Types are inferred from them;
   do not hand-write duplicate interfaces. Any change to a contract needs a
   schema change + test.
8. **Token economy:** deterministic TypeScript for anything repetitive (IDs,
   sums, voice script, editing plan, file ops, UI polling). Claude only for
   reasoning (writing). One structured-output call per writer run; stable
   system prompts (cached); send only the context a task needs.
9. **No speculative CapCut automation.** Unimplemented commands return
   `PENDING_INTEGRATION`. Don't claim an integration works unless tested.
10. Use typed errors from `shared/errors` (stable `code`), not bare `Error`.
11. **Project lock = Lock v2** (`shared/utils/lock.ts`, `docs/LOCKING.md`): lock
    files are immutable and never deleted; never "simplify" it to unlink/rename.
    Any change to it must pass `pnpm test` and `pnpm test:stress`.

## Layout

| Path | Role |
|---|---|
| `orchestrator/src/index.ts` | CLI |
| `orchestrator/src/workflow-engine.ts` | create/run/review/resume/cancel; owns the lock |
| `orchestrator/src/state-manager.ts` | pure `transitions.*` + atomic state persistence (revision check) |
| `orchestrator/src/version-manager.ts` | version allocation, meta, hashing, lock, integrity |
| `orchestrator/src/review-manager.ts` | `review/vN.review.json` lifecycle |
| `orchestrator/src/checkpoint-manager.ts` | `checkpoints/history.jsonl` + `latest.json` |
| `orchestrator/src/output-validator.ts` | per-stage deterministic validation |
| `orchestrator/src/agent-runner.ts` | runs one agent, enforces output contract |
| `agents/*/src` | stage agents (`StageAgent` in `shared/types/agent.ts`) |
| `agents/index.ts` | registry: live vs stub implementation per stage |
| `services/ai` | `AiClient` + Claude implementation (only place that imports the SDK) |
| `services/tts`, `services/media`, `services/automation` | TTS, media inspection/store, Hammerspoon client |
| `automation/hammerspoon` | Lua bridge (installed into `~/.hammerspoon/phamca`) |
| `schemas/` | Zod contracts |
| `tests/` | Vitest |

## Stages

`agent-01` (Script Writer) → `agent-02` (Visual Researcher) → `agent-03`
(TTS + Editing Planner) → `final` (CapCut Automation Executor). Each stage
ends in `waiting_for_review`; APPROVE / REJECT (regenerate) / REVISE (targeted).

## Adding a stage implementation

Implement `StageAgent` → write files into `ctx.outputDir` → return
`{ outputs, summary, tokenUsage }` → register it in `agents/index.ts` → add
validation in `output-validator.ts` → add tests (use `tests/helpers/engine.ts`).

## Claude API usage

`services/ai/claude-client.ts`: model `claude-opus-5-5` (override with
`PHAMCA_MODEL`), `beta.messages.parse` + `betaZodOutputFormat`, effort via
`PHAMCA_EFFORT` (default `medium`), server-side refusal fallback
(`fallbacks: "default"`), system prompt cached. Credentials: `ant auth login`
or `ANTHROPIC_API_KEY`.
