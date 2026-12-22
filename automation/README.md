# Hammerspoon bridge

Node ⇄ Hammerspoon over **HTTP on 127.0.0.1 only** (`hs.httpserver` bound to
`localhost`) with a shared-secret header (`X-PhamCa-Token`). The Node client
also refuses non-loopback hosts.

## Status

| Command | Status |
|---|---|
| `ping` | implemented |
| `get_status` | implemented (CapCut running/frontmost/windows, permissions) |
| `open_capcut` | implemented (non-blocking launch by bundle id `com.lemon.lvoverseas`) |
| `screenshot` | implemented (screen or CapCut window → PNG) |
| `create_project`, `import_assets`, `execute_editing_plan`, `save_project`, `export_video` | **PENDING** – return `PENDING_INTEGRATION` |

> Not yet tested against a live Hammerspoon: Hammerspoon was not installed on
> the development machine. The Node client and executor are tested against a
> local mock of the same protocol.

## Install (you run this)

1. Install Hammerspoon: https://www.hammerspoon.org (or `brew install --cask hammerspoon`).
2. `./automation/scripts/install-hammerspoon.sh`
   - symlinks this folder to `~/.hammerspoon/phamca`
   - creates `~/.hammerspoon/phamca-token` (chmod 600)
   - adds `phamca = require("phamca")` to `~/.hammerspoon/init.lua`
3. Grant Hammerspoon **Accessibility** and **Screen Recording** in
   System Settings → Privacy & Security, then reload the Hammerspoon config.
4. Put the token in `.env`: `PHAMCA_HS_TOKEN=<contents of ~/.hammerspoon/phamca-token>`.
5. Verify:
   ```bash
   pnpm phamca hs ping
   pnpm phamca hs open-capcut
   pnpm phamca hs status
   pnpm phamca hs screenshot --out /tmp/phamca-test.png
   ```

The port defaults to 8787 on both sides. Hammerspoon is a GUI app and does not
see your shell environment, so to change the port edit `M.PORT` in `init.lua`
and set `PHAMCA_HS_PORT` to match.

## Protocol

```
POST http://127.0.0.1:8787/command
X-PhamCa-Token: <secret>
{"id": "<uuid>", "command": "ping", "args": {}}

→ 200 {"id": "...", "ok": true, "command": "ping", "data": {...}, "error": null, "durationMs": 3}
→ 200 {"ok": false, "command": "export_video", "error": {"code": "PENDING_INTEGRATION", "message": "..."}}
→ 401 bad token · 400 bad request/unknown command · 500 Lua error
```

## Design notes for the pending commands

- Prefer deterministic, grouped UI actions (one command per logical step, such
  as "import N files") over many tiny round trips.
- Take screenshots only on failure or at checkpoints, never per click.
- Verify each CapCut UI step on a real machine before marking it implemented;
  CapCut's UI changes between versions.
- Claude is used only for exception handling (one screenshot per decision), see
  `agents/editor/system-prompt.md`.
