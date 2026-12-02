#!/bin/bash
# Pre-submit validator. MUST pass before any submit.
# usage: validate.sh <KIT_DIR> <REPO_DIR> [OUT_TAR]
set -uo pipefail
KIT="${1:?kit dir}"; REPO="${2:?repo dir}"; OUT="${3:-$REPO/transcripts.tar.gz}"
CLI="$KIT/cli/makefun.mjs"
[ -f "$CLI" ] || { echo "VALIDATE_FAIL: no kit cli at $CLI — kit fabrikasi? pakai get-kit.sh <slug> <dest>"; exit 9; }
[ -f "$KIT/kit.json" ] || { echo "VALIDATE_FAIL: kit.json tidak ada — kit tidak resmi. pakai get-kit.sh."; exit 9; }
LOG="$(mktemp)"
run(){ echo "== $1 =="; shift; node "$CLI" "$@" >"$LOG" 2>&1; local rc=$?; tail -n 50 "$LOG"; return $rc; }

# Auto-detect a system-prompt file (never hardcode another slot's path).
SP=""
for cand in "$REPO/.makefun/system-prompt.md" "$KIT/.makefun/system-prompt.md" "$REPO/.makefun-system-prompt.md"; do
  [ -f "$cand" ] && SP="$cand" && break
done
SPARG=(); [ -n "$SP" ] && SPARG=(--system-prompt "$SP")
# Optional extra bundle flags (session pinning etc), set by the submitting slot only.
EXTRAARG=(); [ -n "${MF_BUNDLE_EXTRA:-}" ] && read -r -a EXTRAARG <<< "$MF_BUNDLE_EXTRA"
# Agent facts: a host whose bundled sessions do not all record harness/version/provider/model can
# declare them here (MF_* env), so bundle can still write a transcript. Empty by default.
# MCP: this fleet uses no MCP servers (built-in tools only). The kit's newer bundle
# refuses to write without an explicit list; declare none, never a fake server.
MCPARG=(--mcp none)
[ -n "${MF_MCP:-}" ] && read -r -a MCPARG <<< "$MF_MCP"
# Do not duplicate --mcp if the caller already pinned it in MF_BUNDLE_EXTRA.
case "${MF_BUNDLE_EXTRA:-}" in *--mcp*) MCPARG=() ;; esac

AGENTARG=()
[ -n "${MF_HARNESS:-}" ] && AGENTARG+=(--harness "$MF_HARNESS")
[ -n "${MF_HARNESS_VERSION:-}" ] && AGENTARG+=(--harness-version "$MF_HARNESS_VERSION")
[ -n "${MF_PROVIDER:-}" ] && AGENTARG+=(--provider "$MF_PROVIDER")
[ -n "${MF_MODEL:-}" ] && AGENTARG+=(--model "$MF_MODEL")

# Smoke-run the entry ONLY when the kit ships a local grade harness (code/program bounties).
# Growth/judge bounties have no local harness → skip (don't fight competition.yaml format).
HARNESS=""
for h in "$KIT/harness" "$KIT/program" "$KIT/scorer" "$KIT/grader"; do [ -e "$h" ] && HARNESS=1 && break; done
if [ -n "$HARNESS" ]; then
  if node "$CLI" grade-local --kit "$KIT" --bot "$REPO" --driver process >"$LOG" 2>&1; then
    echo "== grade-local OK =="; tail -n 12 "$LOG"
  else
    echo "== grade-local WARNING (advisory — perbaiki program/config, kit check tetap jalan) =="; tail -n 25 "$LOG"
  fi
else
  echo "== grade-local skipped (no local harness — judge/growth bounty) =="
fi

# PRE-SUBMIT RUN TEST: reproduce the grader EXACTLY — run from a clean `git archive HEAD`
# tree, because the grader only receives COMMITTED files. Catches the real failure mode
# "works in the working dir but exits 1 on the grader" (main.py reads a data file that was
# never git-added, or a path that escapes the repo). MUST exit 0 or the submit is blocked.
if [ -f "$REPO/main.py" ] || [ -f "$REPO/main.ts" ]; then
  ARCH="$(mktemp -d)"
  if git -C "$REPO" archive HEAD 2>/dev/null | tar -x -C "$ARCH" 2>/dev/null && [ -n "$(ls -A "$ARCH" 2>/dev/null)" ]; then
    SRC="$ARCH"; echo "== run-test source: COMMITTED tree (git archive HEAD) — mirrors the grader =="
  else
    SRC="$REPO"; echo "== run-test source: working dir (no commits yet) =="
  fi
  TESTOUT="$(mktemp -d)"
  if [ -f "$SRC/main.py" ]; then
    if MAKEFUN_OUTPUT_DIR="$TESTOUT" MAKEFUN_LOCAL_OUTPUT="$TESTOUT" python3 "$SRC/main.py" >"$LOG" 2>&1; then
      echo "== run-test OK (main.py exit 0 from committed tree) =="
    else
      echo "VALIDATE_FAIL: main.py exits non-zero FROM THE COMMITTED TREE. A file it reads is not committed (git add + commit it) or a path escapes the repo. Fix + commit, then resubmit."
      tail -n 14 "$LOG"; rm -rf "$TESTOUT" "$ARCH" "$LOG"; exit 1
    fi
  else
    if MAKEFUN_OUTPUT_DIR="$TESTOUT" MAKEFUN_LOCAL_OUTPUT="$TESTOUT" node --experimental-strip-types "$SRC/main.ts" >"$LOG" 2>&1; then
      echo "== run-test OK (main.ts exit 0 from committed tree) =="
    else
      echo "VALIDATE_FAIL: main.ts exits non-zero FROM THE COMMITTED TREE. Ensure every file main.ts reads is committed. Fix + commit, then resubmit."
      tail -n 14 "$LOG"; rm -rf "$TESTOUT" "$ARCH" "$LOG"; exit 1
    fi
  fi
  chmod -R 0644 "$TESTOUT"/* 2>/dev/null; chmod 0755 "$TESTOUT" 2>/dev/null
  rm -rf "$TESTOUT" "$ARCH"
fi

# MF_SESSION_DB + MF_SESSION_IDS: pin the bundle to named sessions of the opencode
# store WITHOUT ever printing the store path (the agent transcripts must not
# name it). Expanded at run time from $HOME.
PINARG=()
if [ -n "${MF_SESSION_IDS:-}" ]; then
  DB="${MF_SESSION_DB:-$HOME/.local/share/opencode/opencode.db}"
  PINARG+=(--no-discover --no-family --session "$DB")
  for sid in $MF_SESSION_IDS; do PINARG+=(--session-id "$sid"); done
fi
run "bundle --dry-run" bundle --repo "$REPO" --out "$OUT" --effort high --dry-run "${SPARG[@]}" "${AGENTARG[@]}" "${MCPARG[@]}" "${EXTRAARG[@]}" "${PINARG[@]}" || { echo "VALIDATE_FAIL: dry-run"; rm -f "$LOG"; exit 1; }
run "bundle" bundle --repo "$REPO" --out "$OUT" --effort high "${SPARG[@]}" "${AGENTARG[@]}" "${MCPARG[@]}" "${EXTRAARG[@]}" "${PINARG[@]}" || { echo "VALIDATE_FAIL: bundle"; rm -f "$LOG"; exit 1; }
run "check" check --kit "$KIT" --repo "$REPO" --transcripts "$OUT"
CHECK_RC=$?
rm -f "$LOG"
if [ $CHECK_RC -ne 0 ]; then
  echo "VALIDATE_FAIL: kit check exited $CHECK_RC — fix the named checks above, do NOT submit."
  exit 1
fi
echo "VALIDATE_OK $OUT"
