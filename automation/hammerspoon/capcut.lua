-- CapCut Desktop helpers. Only verified, non-speculative operations:
-- launching/focusing the app and reporting its state. Project creation,
-- import, timeline editing and export are PENDING (see init.lua handlers).

local M = {}

M.BUNDLE_ID = "com.lemon.lvoverseas" -- CapCut (international) for macOS

local function app()
  return hs.application.get(M.BUNDLE_ID)
end

function M.status()
  local a = app()
  local status = {
    bundleId = M.BUNDLE_ID,
    running = a ~= nil,
    frontmost = false,
    windows = {},
    accessibility = hs.accessibilityState(false),
  }
  if hs.screenRecordingState then
    status.screenRecording = hs.screenRecordingState(false)
  end
  if a then
    status.frontmost = a:isFrontmost()
    status.pid = a:pid()
    for _, w in ipairs(a:allWindows()) do
      local f = w:frame()
      table.insert(status.windows, { title = w:title(), x = f.x, y = f.y, w = f.w, h = f.h })
    end
  end
  return status
end

-- Non-blocking: launches or focuses CapCut and returns immediately. The Node
-- side polls get_status until `running` and a window are reported.
function M.open()
  local launched = hs.application.launchOrFocusByBundleID(M.BUNDLE_ID)
  if not launched then
    return false, nil, { code = "LAUNCH_FAILED", message = "could not launch " .. M.BUNDLE_ID .. " (is CapCut installed?)" }
  end
  return true, { launched = true, bundleId = M.BUNDLE_ID }
end

function M.mainWindow()
  local a = app()
  if not a then return nil end
  return a:mainWindow() or a:focusedWindow()
end

return M
