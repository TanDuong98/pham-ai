-- Pham Ca AI – Hammerspoon bridge (entry point)
--
-- Installed as ~/.hammerspoon/phamca/ (symlink to this folder) and loaded from
-- your ~/.hammerspoon/init.lua with:   phamca = require("phamca")
--
-- Starts an HTTP server bound to the LOOPBACK interface only. Every request
-- must carry the shared secret from ~/.hammerspoon/phamca-token in the
-- X-PhamCa-Token header. Commands are dispatched to phamca.capcut / actions.

local capcut = require("phamca.capcut")
local screenshot = require("phamca.actions.screenshot")

local M = {}
M.VERSION = "0.1.0"
M.PORT = tonumber(os.getenv("PHAMCA_HS_PORT") or "") or 8787

local log = hs.logger.new("phamca", "info")

local function readToken()
  local path = os.getenv("HOME") .. "/.hammerspoon/phamca-token"
  local f = io.open(path, "r")
  if not f then return nil end
  local token = f:read("*l")
  f:close()
  if token then token = token:gsub("%s+", "") end
  if token == "" then return nil end
  return token
end

local function header(headers, name)
  name = name:lower()
  for k, v in pairs(headers or {}) do
    if type(k) == "string" and k:lower() == name then return v end
  end
  return nil
end

local function reply(status, tbl)
  return hs.json.encode(tbl), status, { ["Content-Type"] = "application/json" }
end

local function pendingIntegration(command)
  return false, nil, {
    code = "PENDING_INTEGRATION",
    message = command .. " is not implemented yet (no speculative CapCut UI automation).",
  }
end

-- Each handler returns ok(boolean), data(table|nil), err(table|nil)
local handlers = {
  ping = function()
    return true, {
      pong = true,
      bridgeVersion = M.VERSION,
      hammerspoonVersion = hs.processInfo and hs.processInfo.version or nil,
      accessibility = hs.accessibilityState(false),
      time = os.time(),
    }
  end,
  get_status = function() return true, capcut.status() end,
  open_capcut = function() return capcut.open() end,
  screenshot = function(args) return screenshot.capture(args or {}) end,
  create_project = function() return pendingIntegration("create_project") end,
  import_assets = function() return pendingIntegration("import_assets") end,
  execute_editing_plan = function() return pendingIntegration("execute_editing_plan") end,
  save_project = function() return pendingIntegration("save_project") end,
  export_video = function() return pendingIntegration("export_video") end,
}

local function handle(method, path, headers, body)
  local started = hs.timer.secondsSinceEpoch()
  if method ~= "POST" or path ~= "/command" then
    return reply(404, { ok = false, command = "", error = { code = "NOT_FOUND", message = "POST /command only" } })
  end
  local token = readToken()
  if not token then
    return reply(500, { ok = false, command = "", error = { code = "NO_TOKEN", message = "~/.hammerspoon/phamca-token is missing" } })
  end
  if header(headers, "x-phamca-token") ~= token then
    return reply(401, { ok = false, command = "", error = { code = "UNAUTHORIZED", message = "bad token" } })
  end

  local okDecode, req = pcall(hs.json.decode, body or "")
  if not okDecode or type(req) ~= "table" or type(req.command) ~= "string" then
    return reply(400, { ok = false, command = "", error = { code = "BAD_REQUEST", message = "expected JSON {id, command, args}" } })
  end

  local fn = handlers[req.command]
  if not fn then
    return reply(400, { id = req.id, ok = false, command = req.command, error = { code = "UNKNOWN_COMMAND", message = "unknown command" } })
  end

  local okCall, ok, data, err = pcall(fn, req.args)
  local elapsed = math.floor((hs.timer.secondsSinceEpoch() - started) * 1000)
  if not okCall then
    log.e("command " .. req.command .. " crashed: " .. tostring(ok))
    return reply(500, { id = req.id, ok = false, command = req.command, durationMs = elapsed,
      error = { code = "LUA_ERROR", message = tostring(ok) } })
  end
  log.i(string.format("%s -> %s (%dms)", req.command, ok and "ok" or "failed", elapsed))
  return reply(200, { id = req.id, ok = ok and true or false, command = req.command, data = data, error = err, durationMs = elapsed })
end

function M.start()
  if M.server then M.server:stop() end
  M.server = hs.httpserver.new(false, false)
  M.server:setInterface("localhost") -- loopback only: never exposed to the network
  M.server:setPort(M.PORT)
  M.server:setCallback(handle)
  M.server:start()
  log.i("Pham Ca bridge listening on 127.0.0.1:" .. M.PORT)
  return M
end

function M.stop()
  if M.server then M.server:stop(); M.server = nil end
end

M.start()
return M
