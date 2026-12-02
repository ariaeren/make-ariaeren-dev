#!/bin/bash
# Ukur house baseline resmi sekali per slug (jika kit punya baselines/) untuk gate final-set.
set -uo pipefail
KIT="${1:?kit}"; SLUG="${2:?slug}"; BASE_FILE=/var/mf-agents/baselines.json
python3 - "$BASE_FILE" "$SLUG" <<'PY'
import json,sys
try: d=json.load(open(sys.argv[1]))
except: d={}
raise SystemExit(0 if d.get(sys.argv[2]) else 1)
PY
[ $? -eq 0 ] && exit 0
[ -d "$KIT/baselines" ] || exit 0
BBOT=$(find "$KIT/baselines" -maxdepth 3 \( -name main.ts -o -name main.py -o -name main.js \) -printf '%h\n' 2>/dev/null | head -1)
[ -n "$BBOT" ] || exit 0
BOUT=$(mktemp /tmp/base-XXXXXX.out)
( cd "$KIT" && timeout "${GRADE_TIMEOUT:-1200}" node cli/makefun.mjs grade-local --kit . --bot "$BBOT" --driver process ) >"$BOUT" 2>&1 || true
BSCORE=$(python3 - "$BOUT" <<'PY'
import re,json,sys
t=open(sys.argv[1]).read(); m=re.search(r'^scores\s+(\{.*\})',t,re.M)
print(json.loads(m.group(1)).get('score','') if m else '')
PY
)
if [ -n "$BSCORE" ]; then
  python3 - "$BASE_FILE" "$SLUG" "$BSCORE" <<'PY'
import json,sys
p=sys.argv[1]
try: d=json.load(open(p))
except: d={}
d[sys.argv[2]]=int(float(sys.argv[3])); json.dump(d,open(p,'w'),indent=2)
PY
  echo "BASELINE_MEASURED: $SLUG house baseline=$BSCORE"
fi
rm -f "$BOUT"
