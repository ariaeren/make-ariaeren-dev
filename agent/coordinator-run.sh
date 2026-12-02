#!/bin/bash
# Run one GLM coordinator tick. Lock prevents overlap. Reuses one coordinator session.
set -uo pipefail
ROOT=/root/agent; OC=/root/.opencode/bin/opencode
CFG_MODEL=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync("/root/agent/coordinator-config.json","utf8")).model||"")}catch{console.log("")}' 2>/dev/null)
MODEL=${COORDINATOR_MODEL:-${CFG_MODEL:-freemodel/claude-haiku-5.5}}
LOCK=$ROOT/.coordinator.lock; SIDFILE=$ROOT/coordinator-session.txt; LOG=$ROOT/coordinator.log
printf '%s' "$MODEL" > "$ROOT/coordinator-model.txt"
exec 9>"$LOCK"; flock -n 9 || { echo "$(date -u +%FT%TZ) skip: coordinator already running" >> "$LOG"; exit 0; }
# Owner Stop-all from /model: no coordinator LLM tick, no token burn, claims intact.
if python3 -c 'import json,sys; sys.exit(0 if json.load(open("/root/agent/agents-paused.json")).get("paused") else 1)' 2>/dev/null; then
  echo "$(date -u +%FT%TZ) skipped: owner paused all agents" >> "$LOG"
  exit 0
fi
# FOCUS mode: deterministic strategy only. No LLM coordinator tick, no token burn, no
# chance of the model wandering to a crowded board while the top-1 push is active.
if python3 -c 'import json,sys; sys.exit(0 if json.load(open("/var/mf-agents/focus.json")).get("enabled") else 1)' 2>/dev/null; then
  node "$ROOT/coordinator.mjs" context >> "$LOG" 2>&1 || true
  node "$ROOT/strategy.mjs" >> "$LOG" 2>&1 || true
  node "$ROOT/coordinator.mjs" ensure >> "$LOG" 2>&1 || true
  echo "$(date -u +%FT%TZ) focus mode: deterministic strategy only (LLM skipped)" >> "$LOG"
  exit 0
fi
# PORTFOLIO mode: the deterministic money policy is the coordinator. No LLM tick, no
# token burn, no wandering to a crowded board. Paid places first; #1 only as upside.
if python3 -c 'import json,sys; sys.exit(0 if json.load(open("/var/mf-agents/portfolio.json")).get("enabled") else 1)' 2>/dev/null; then
  node "$ROOT/coordinator.mjs" context >> "$LOG" 2>&1 || true
  node "$ROOT/strategy.mjs" >> "$LOG" 2>&1 || true
  node "$ROOT/coordinator.mjs" ensure >> "$LOG" 2>&1 || true
  echo "$(date -u +%FT%TZ) portfolio mode: deterministic money policy (LLM skipped)" >> "$LOG"
  exit 0
fi
node "$ROOT/coordinator.mjs" context >/tmp/coord-context.out 2>&1 || { echo "$(date -u +%FT%TZ) context failed" >> "$LOG"; exit 1; }
STRAT=$(node "$ROOT/strategy.mjs" 2>&1) || { echo "$(date -u +%FT%TZ) strategy failed: $STRAT" >> "$LOG"; exit 1; }
NEED=$(node -e 'const s=require("/root/agent/strategy.json");process.exit(s.need_model?0:1)' 2>/dev/null; echo $?)
if [ "$NEED" != "0" ]; then
  echo "$(date -u +%FT%TZ) strategy-only: $STRAT" >> "$LOG"
  node "$ROOT/coordinator.mjs" ensure >> "$LOG" 2>&1 || true
  exit 0
fi
SID=""; [ -f "$SIDFILE" ] && SID=$(cat "$SIDFILE" 2>/dev/null || true)
ARGS=(run --standalone --agent makefun-coordinator --model "$MODEL" --auto --format json --title coordinator)
[ -n "$SID" ] && ARGS+=(--session "$SID")
ARGS+=("Coordinator tick. Baca /root/agent/coordinator-context.json dan tulis direktif untuk slot 1-4 via coordinator.mjs set. Jangan membangun entry. Satu ringkasan per slot.")
TS=$(date -u +%FT%TZ)
TICK=$(mktemp /tmp/coord-tick-XXXXXX)
timeout 300 "$OC" "${ARGS[@]}" > "$TICK" 2>&1
RC=$?
cat "$TICK" >> "$LOG"
NEWSID=$(grep -o '"sessionID":"[^"]*"' "$TICK" | tail -1 | cut -d'"' -f4 || true)
[ -n "$NEWSID" ] && printf '%s' "$NEWSID" > "$SIDFILE"
if grep -qE 'provider\.quota|FreeUsageLimit|requires approximately [0-9]+ tokens' "$TICK"; then
  # Session context terlalu besar / kuota habis: rotasi sesi, pakai direktif deterministik.
  rm -f "$SIDFILE"
  echo "$TS coordinator session rotated after quota/context error; strategy directives retained" >> "$LOG"
  RC=0
fi
rm -f "$TICK"
node "$ROOT/coordinator.mjs" ensure >> "$LOG" 2>&1 || true
# Backoff model review 30m whether success/failure; strategy still updates every tick.
node -e 'const fs=require("fs");const p="/root/agent/.nudge-state.json";let n={};try{n=JSON.parse(fs.readFileSync(p,"utf8"))}catch{};n.strategyLastModel=Date.now();fs.writeFileSync(p,JSON.stringify(n,null,2))' 2>/dev/null || true
echo "$TS coordinator rc=$RC sid=${NEWSID:-$SID}" >> "$LOG"
exit "$RC"
