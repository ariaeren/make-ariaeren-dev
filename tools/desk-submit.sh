#!/bin/bash
# Desk/v1 submit wrapper: status gate + makefun desk submit. One finding per call.
set -uo pipefail
KIT="${1:?kit}"; shift
[ -f "$KIT/cli/makefun.mjs" ] || { echo "DESK_SUBMIT_BLOCKED: kit CLI tidak ada"; exit 1; }
ST=$(node /var/mf-agents/tools/status.mjs api grading 2>&1); SRC=$?; echo "$ST"
[ "$SRC" -eq 0 ] || { echo "DESK_SUBMIT_BLOCKED_STATUS: make.fun hold"; exit 1; }
node "$KIT/cli/makefun.mjs" desk submit "$@" --keypair /var/makefun/keypair.json
