#!/usr/bin/env bash
# Installs the Pham Ca bridge into ~/.hammerspoon (run this yourself; it is
# not run automatically). Idempotent.
#
#   1. symlinks automation/hammerspoon → ~/.hammerspoon/phamca
#   2. creates ~/.hammerspoon/phamca-token (random secret, chmod 600) if absent
#   3. appends `phamca = require("phamca")` to ~/.hammerspoon/init.lua if absent
#
# Afterwards: reload Hammerspoon config, then put the token into .env as
# PHAMCA_HS_TOKEN.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HS_DIR="${HOME}/.hammerspoon"
LINK="${HS_DIR}/phamca"
TOKEN_FILE="${HS_DIR}/phamca-token"
INIT="${HS_DIR}/init.lua"

mkdir -p "${HS_DIR}"

if [[ -e "${LINK}" && ! -L "${LINK}" ]]; then
  echo "error: ${LINK} exists and is not a symlink; remove it first" >&2
  exit 1
fi
ln -sfn "${REPO_DIR}/automation/hammerspoon" "${LINK}"
echo "linked ${LINK} -> ${REPO_DIR}/automation/hammerspoon"

if [[ ! -s "${TOKEN_FILE}" ]]; then
  (umask 077; openssl rand -hex 24 > "${TOKEN_FILE}")
  echo "created ${TOKEN_FILE}"
fi
chmod 600 "${TOKEN_FILE}"

touch "${INIT}"
if ! grep -q 'require("phamca")' "${INIT}"; then
  printf '\n-- Pham Ca AI bridge\nphamca = require("phamca")\n' >> "${INIT}"
  echo "added require(\"phamca\") to ${INIT}"
fi

echo
echo "Next steps:"
echo "  1. Reload Hammerspoon (menu bar → Reload Config)."
echo "  2. Grant Hammerspoon Accessibility and Screen Recording permissions."
echo "  3. Add to .env:  PHAMCA_HS_TOKEN=$(cat "${TOKEN_FILE}")"
echo "  4. Test:         pnpm phamca hs ping"
