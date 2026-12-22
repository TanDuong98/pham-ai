-- Screenshot action. Requires the macOS "Screen Recording" permission for
-- Hammerspoon (System Settings → Privacy & Security → Screen Recording).
--
-- args.path   absolute .png path (required; Node chooses it inside the project)
-- args.target "screen" (default) | "capcut" (CapCut main window only)

local capcut = require("phamca.capcut")

local M = {}

function M.capture(args)
  local path = args.path
  if type(path) ~= "string" or path:sub(1, 1) ~= "/" or not path:match("%.png$") then
    return false, nil, { code = "BAD_ARGS", message = "args.path must be an absolute .png path" }
  end
  if path:find("%.%.") then
    return false, nil, { code = "BAD_ARGS", message = "args.path must not contain '..'" }
  end

  local image
  if args.target == "capcut" then
    local win = capcut.mainWindow()
    if not win then
      return false, nil, { code = "NO_WINDOW", message = "CapCut has no window to capture" }
    end
    image = win:snapshot()
  else
    local screen = hs.screen.mainScreen()
    image = screen and screen:snapshot() or nil
  end
  if not image then
    return false, nil, { code = "CAPTURE_FAILED", message = "snapshot returned nil (Screen Recording permission?)" }
  end

  if not image:saveToFile(path) then
    return false, nil, { code = "SAVE_FAILED", message = "could not write " .. path }
  end
  local size = image:size()
  return true, { path = path, width = size.w, height = size.h, target = args.target or "screen" }
end

return M
