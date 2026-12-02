#!/bin/bash
# UNIVERSAL PRE-SUBMIT CORRECTNESS GATE (all agents, all bounties).
# - metric/program bounties: run the entry on the kit's practice set, run the kit's
#   scorer, and require a near-max score. A partial solver is a failed entry.
# - judge/text bounties: skip scoring; validate.sh remains the gate.
# - metric without a local scorer: require a fresh grade-local; never submit blind.
set -uo pipefail
KIT="${1:?kit}"; REPO="${2:?repo}"; SLUG="$(basename "$REPO")"
cd "$REPO" || { echo "VERIFY_FAIL: repo missing"; exit 1; }

# Judge/text bounties have no deterministic local score.
if grep -qiE 'method:[[:space:]]*(judge|judges)' "$KIT/competition.yaml" 2>/dev/null || \
   grep -qiE '^category:[[:space:]]*(growth|writing)' "$KIT/competition.yaml" 2>/dev/null; then
  echo "VERIFY_SKIP: judge/text bounty — validate.sh is the gate"
  exit 0
fi

SCORER=""
for c in "$KIT/program/scorer/score.ts" "$KIT/scorer/score.ts" "$KIT/program/scorer/score.mjs" "$KIT/scorer/score.mjs"; do
  [ -f "$c" ] && SCORER="$c" && break
done
IN=""
for d in "$KIT/practice/input" "$KIT/input"; do [ -d "$d" ] && IN="$d" && break; done
REF=""
for d in "$KIT/practice/reference" "$KIT/reference"; do [ -d "$d" ] && REF="$d" && break; done

if [ -n "$SCORER" ] && [ -n "$IN" ] && [ -n "$REF" ]; then
  OUT="$(mktemp -d)"; SCORES="$(mktemp -d)"
  if [ -f main.py ]; then
    MAKEFUN_INPUT_DIR="$IN" MAKEFUN_OUTPUT_DIR="$OUT" timeout 75 python3 main.py >/tmp/verify-run.log 2>&1; RC=$?
  elif [ -f main.ts ]; then
    MAKEFUN_INPUT_DIR="$IN" MAKEFUN_OUTPUT_DIR="$OUT" timeout 75 node --experimental-strip-types main.ts >/tmp/verify-run.log 2>&1; RC=$?
  else
    echo "VERIFY_FAIL: no main.py/main.ts at repo root"; rm -rf "$OUT" "$SCORES"; exit 1
  fi
  if [ "$RC" -ne 0 ]; then
    echo "VERIFY_FAIL: entry exited $RC on the practice set"; tail -20 /tmp/verify-run.log; rm -rf "$OUT" "$SCORES"; exit 1
  fi
  MAKEFUN_OUTPUT_DIR="$OUT" MAKEFUN_REFERENCE_DIR="$REF" MAKEFUN_SCORES_DIR="$SCORES" \
    timeout 60 node --experimental-strip-types "$SCORER" >/tmp/verify-score.log 2>&1; SRC=$?
  if [ "$SRC" -ne 0 ] || [ ! -f "$SCORES/scores.json" ]; then
    echo "VERIFY_FAIL: scorer did not write scores.json"; tail -20 /tmp/verify-score.log; rm -rf "$OUT" "$SCORES"; exit 1
  fi
  RES="$(python3 - "$SCORES/scores.json" "$SCORES/checks.json" <<'PY'
import json,sys
d=json.load(open(sys.argv[1])); score=int(d.get('score') or 0); answered=int(d.get('answered') or 0); inst=int(d.get('instances') or 0)
fails=[]
try:
 for c in json.load(open(sys.argv[2])):
  if not c.get('pass'): fails.append(c.get('key'))
except: pass
print(score,answered,inst,','.join(map(str,fails)))
PY
)"
  SCORE=$(echo "$RES" | awk '{print $1}'); ANS=$(echo "$RES" | awk '{print $2}'); INST=$(echo "$RES" | awk '{print $3}'); FAILS=$(echo "$RES" | cut -d' ' -f4-)
  echo "VERIFY_RESULT: score=$SCORE answered=$ANS/$INST failed=${FAILS:-none}"
  rm -rf "$OUT" "$SCORES"
  if [ "$ANS" -lt "$INST" ] || [ "$SCORE" -lt 990000 ]; then
    echo "VERIFY_FAIL: partial/incorrect entry (need all instances and score >= 990000). Failed: ${FAILS:-unknown}. Fix and re-grade; do NOT submit."
    exit 1
  fi
  echo "VERIFY_OK: all instances pass at near-max score"
  exit 0
fi

# Metric without a local scorer: require a fresh official grade-local, never blind submit.
if [ -f /var/mf-agents/tools/grade.sh ]; then
  if bash /var/mf-agents/tools/grade.sh "$KIT" "$REPO" >/tmp/verify-grade.log 2>&1; then
    echo "VERIFY_GRADE_OK"; tail -6 /tmp/verify-grade.log
    exit 0
  fi
  echo "VERIFY_FAIL: grade-local failed; fix the entry before submit"; tail -15 /tmp/verify-grade.log
  exit 1
fi
echo "VERIFY_FAIL: metric bounty has no local scorer and no grade.sh — refusing blind submit"
exit 1
