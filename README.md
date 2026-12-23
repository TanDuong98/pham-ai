# Pham Ca AI

Local-first AI video production for the **Pham Ca** TikTok channel: 2–3 minute
vertical music-storytelling videos, built by three agents coordinated by an
Orchestrator. **A human reviews and approves every stage** before the next one runs.

- Local-first: no database, no servers. Everything lives in `projects/<id>/` as JSON and media.
- Every agent output is versioned and validated with Zod before review.
- Interrupted runs can be recovered (`resume`).
- Low token use: Claude writes the script, and deterministic code does everything else.

## Workflow

```
create ─► Agent 01 Script Writer ──► REVIEW ─┐
                ▲   (reject/revise)   │      │ approve
                └─────────────────────┘      ▼
          Agent 02 Visual Researcher ──► REVIEW ─► approve
                                                   ▼
          Agent 03 TTS + Editing Planner ──► REVIEW ─► approve
                                                   ▼
          Agent 03 CapCut Automation Executor ──► REVIEW ─► approve ─► COMPLETED
```

| Stage | Implementation (live) | Outputs (`<stage>/output/vN/`) |
|---|---|---|
| `agent-01` Script Writer | Claude (1 structured call/run) | `research.json`, `script.md`, `storyboard.json`, `voice-script.txt` |
| `agent-02` Visual Researcher | Local inbox → content-addressed asset store (deterministic) | `asset-manifest.json`, `search-brief.md`, files in `agent-02/assets/` |
| `agent-03` Editing Planner | Placeholder TTS + deterministic planner | `editing-plan.json`, `audio/voice-*.wav` |
| `final` Automation Executor | Hammerspoon proof of concept (ping/open/screenshot) | `execution-report.json` |

Review decisions:

- **approve**: re-validates the files (you may hand-edit them during review), locks the version and moves to the next stage.
- **revise --feedback "..."**: the same agent gets the previous version plus your feedback and makes targeted changes. The result is a new version.
- **reject --feedback "..."**: the same agent regenerates from scratch with your feedback. The result is a new version.

How a decision is recorded:

1. The engine checks that the review is still undecided, and remembers a hash of
   the review file at that moment.
2. For **approve** it re-validates the outputs and hashes them.
3. It writes the decision into `review/vN.review.json`. For **approve** this
   includes `approvedOutputs`, the path and sha256 of every approved file.
   If the review file changed since step 1, nothing is recorded and you decide again.
4. Only after that does it lock the version (approve only) and update
   `workflow-state.json`.

If a command is interrupted after step 3, `pnpm phamca resume <id>` finishes it
from the recorded decision. A recorded approval is replayed only if the outputs
still validate and are byte-for-byte the files in `approvedOutputs`; otherwise
`resume` refuses, names the changed files, and changes nothing. Review files
written before `approvedOutputs` existed are replayed if the outputs validate.

Earlier versions are never overwritten, and the next stage never starts without approval.

## Install

Requirements: macOS, Node ≥ 22.18 (tested on 24.14), pnpm via Corepack.

```bash
corepack enable            # once; puts `pnpm` on PATH (or prefix commands with `corepack pnpm`)
pnpm install
cp .env.example .env       # then edit
pnpm typecheck && pnpm test
```

Claude credentials (for Agent 01 in live mode): `ant auth login`, or set `ANTHROPIC_API_KEY` in `.env`.

Hammerspoon and CapCut setup: see [automation/README.md](automation/README.md).

## Usage

```bash
# Try the whole loop offline (no tokens, placeholder outputs)
PHAMCA_MODE=stub pnpm phamca create --song "Hạ Trắng" --artist "Trịnh Công Sơn"

# Real project
pnpm phamca create --song "Hạ Trắng" --artist "Trịnh Công Sơn" --year 1961 \
  --notes "Story notes..." --lyrics ./lyrics-excerpt.txt --music ./bgm.mp3

pnpm phamca status  phamca_001          # what to review, and where the files are
pnpm phamca review  phamca_001 revise --feedback "Mở đầu bằng một câu hỏi"
pnpm phamca review  phamca_001 approve  # records the approval, then runs the next stage
pnpm phamca review  phamca_001 approve --no-continue   # approve only
pnpm phamca run     phamca_001          # (re)run the current stage
pnpm phamca resume  phamca_001          # recover after a crash/kill, then continue
pnpm phamca history phamca_001          # checkpoint journal
pnpm phamca list
pnpm phamca unlock  phamca_001          # show the project lock; clear a stale one (see "Project lock")
```

Agent 02 (live) reads media you supply. Put files in
`projects/<id>/agent-02/inbox/<sceneId>/`. `search-brief.md` lists what each
scene needs. You can optionally add `<file>.source.json` next to a file to
record its provenance and license:

```json
{ "provider": "pexels", "sourceUrl": "https://…", "pageUrl": "https://…", "author": "…",
  "license": { "name": "Pexels License", "url": "https://www.pexels.com/license/", "attributionRequired": false, "attribution": null } }
```

Exit codes: `0` ok · `1` error · `2` a stage ran but failed (see the message, fix, `run` again).

## Project lock

Every command that changes a project holds its lock; a second command on the
same project fails immediately with `PROJECT_LOCKED` (nothing queues). If a
command crashed, the next one takes the lock over automatically, but only when
the recorded owner was on this Mac and its process is confirmed dead. Anything
uncertain (empty or damaged lock files, another hostname, unknown process
state, a pre-v2 `.lock` file) blocks until you clear it yourself:

```bash
pnpm phamca unlock phamca_001                          # show owner, state and generation
pnpm phamca unlock phamca_001 --generation 4           # clear it (asks y/N)
pnpm phamca unlock phamca_001 --generation 4 --yes     # non-interactive
pnpm phamca unlock phamca_001 --legacy                 # remove a pre-v2 .lock file
```

`unlock` never clears a lock whose owner is a live process on this Mac. The lock
needs a filesystem with atomic hard links (APFS/HFS+); elsewhere commands fail
with `LOCK_UNSUPPORTED` instead of locking unsafely. Details and limitations:
[docs/LOCKING.md](docs/LOCKING.md).

## Project folder

```
projects/phamca_001/
├── project.json                 song, requirements, attachments
├── workflow-state.json          state machine (atomic writes, revision counter)
├── .locks/                      project lock: immutable gen-N.lock / gen-N.released files
│                                (see docs/LOCKING.md; never edit or delete by hand)
├── checkpoints/                 history.jsonl (append-only) + latest.json
├── logs/                        workflow.log (Pino JSON), screenshots/
├── agent-01/
│   ├── input/vN.json            exactly what went into run N (mode, feedback, upstream hashes)
│   ├── output/vN/               outputs of run N (immutable)
│   ├── review/vN.review.json    files to review + decision + feedback
│   └── versions/vN.meta.json    status, sha256 of outputs, tokens, locked/edited flags
├── agent-02/  (same) + assets/<sceneId>/ (content-addressed) + inbox/<sceneId>/
├── agent-03/  (same) + capcut-project/
├── final/     (same)            execution-report.json, final.mp4 (once export exists)
└── audio/                       voice-<hash>.wav (+ .json), music.*
```

Status meanings (`workflow-state.json`):

| Project status | Meaning |
|---|---|
| `created` | nothing has run yet |
| `running` | not blocked on you: a stage is executing, or is ready to run |
| `waiting_for_review` | open the files listed by `status` and decide |
| `failed` | current stage failed; fix and `run` (new version) |
| `completed` / `cancelled` | terminal |

Agent statuses: `pending`, `running`, `waiting_for_review`, `approved`, `rejected`, `failed`.

## Configuration (`.env`)

| Variable | Default | |
|---|---|---|
| `PHAMCA_MODE` | `live` | `stub` = offline fixtures for every stage |
| `PHAMCA_PROJECTS_DIR` | `projects` | |
| `PHAMCA_MODEL` | `claude-opus-5-5` | |
| `PHAMCA_EFFORT` | `medium` | `low`…`max`; lower uses fewer tokens |
| `PHAMCA_TTS_PROVIDER` | `silent` | placeholder WAV; real providers pending |
| `PHAMCA_MEDIA_PROVIDER` | `local` | `pexels` / `pixabay` pending |
| `PHAMCA_HS_PORT` / `PHAMCA_HS_TOKEN` / `PHAMCA_HS_TIMEOUT_MS` | `8787` / – / `15000` | Hammerspoon bridge |
| `LOG_LEVEL` | `warn` | stderr level; the per-project log is always debug |

## Integration status

| Capability | Status |
|---|---|
| Workflow, versions, reviews, checkpoints, recovery, locking | ✅ implemented and tested |
| Agent 01 Claude writer | ✅ implemented; tested with a fake client. **Not yet run against the live API.** |
| Agent 02 local inbox + media validation | ✅ implemented and tested |
| Agent 02 Pexels / Pixabay search + download | ⏳ pending (needs `PEXELS_API_KEY` / `PIXABAY_API_KEY`) |
| TTS | ⏳ pending real provider; `silent` placeholder works |
| Agent 03 deterministic planner | ✅ implemented and tested (free-text plan revision by AI is pending) |
| Hammerspoon ping / open CapCut / status / screenshot | ✅ written; Node side tested with a mock bridge. **Lua not yet run** (Hammerspoon not installed) |
| CapCut create / import / timeline / save / export | ⏳ pending (returns `PENDING_INTEGRATION`) |
