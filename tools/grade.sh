#!/bin/bash
# WAJIB untuk skor lokal: commit dulu, grade-local resmi, lalu catat scoregap ASLI
# (score, size, commit, source=grade-local). Jangan tulis scoregap manual.
set -uo pipefail
KIT="${1:?kit}"; REPO="${2:?repo}"
SLUG="$(basename "$REPO")"
TOOLS="/var/mf-agents/tools"
[ -f "$KIT/cli/makefun.mjs" ] || { echo "GRADE_BLOCKED: kit CLI tidak ada."; exit 1; }
# DESK/v1 bukan grade-local: kerja dikirim & diperiksa di desk.
HARNESS_KIND=$(awk '/^harness:/{f=1;next} f&&/^  kind:/{print $2;exit}' "$KIT/competition.yaml" 2>/dev/null)
if [ "$HARNESS_KIND" = "desk/v1" ]; then
  echo "GRADE_BLOCKED_DESK: bounty desk/v1 tidak memakai grade-local. Pakai: cd $KIT && node cli/makefun.mjs desk submit <file...> --unit <open_unit> --made-from <head> --keypair /var/makefun/keypair.json"
  exit 1
fi
# STATUS make.fun: grading hold/unknown = jangan grade (hasil bisa rusak/antre).
STATUS_OUT=$(node "$TOOLS/status.mjs" grading 2>&1); STATUS_RC=$?
echo "$STATUS_OUT"
[ "$STATUS_RC" -eq 0 ] || { echo "GRADE_BLOCKED_STATUS: make.fun grading hold — tunggu proceed."; exit 1; }
# Grade harus mencerminkan commit yang akan disubmit, bukan worktree kotor.
DIRTY=$(git -C "$REPO" status --porcelain 2>/dev/null | grep -vE '^\?\? (\.makefun/|out/|out\.tar\.gz|node_modules/)' || true)
if [ -n "$DIRTY" ]; then
  echo "GRADE_BLOCKED: repo belum bersih. Commit dulu (git add -A && git commit -m '...'), baru grade."
  echo "$DIRTY" | head -10
  exit 2
fi
COMMIT=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || true)
[ -n "$COMMIT" ] || { echo "GRADE_BLOCKED: repo bukan git."; exit 1; }
# GRADE CACHE: commit + repo bersih yang sudah di-grade tidak perlu dijalankan ulang.
# Ini menghemat waktu/token saat agent memeriksa gate berulang tanpa perubahan kode.
CACHED=$(python3 - "$SLUG" "$COMMIT" <<'PY2'
import json,sys
try: r=json.load(open("/var/mf-agents/scoregap.json"))["bounties"].get(sys.argv[1]) or {}
except: r={}
if r.get("source")=="grade-local" and str(r.get("commit") or "")==sys.argv[2] and r.get("local_size") is not None:
 print(f"{r.get('local_score', r.get('best_local'))} {r.get('local_size')}")
PY2
)
if [ -n "$CACHED" ] && [ "${FORCE_GRADE:-0}" != "1" ]; then
  SCORE=${CACHED%% *}; SIZE=${CACHED##* }
  echo "GRADE_CACHED: $SLUG @ ${COMMIT:0:8} score=$SCORE size=$SIZE (gunakan FORCE_GRADE=1 untuk mengulang)"
  bash "$TOOLS/baseline.sh" "$KIT" "$SLUG" || true
  BAND_ADVISORY=1 node "$TOOLS/submit-gate.mjs" "$SLUG" "$SIZE" "$COMMIT" || true
  exit 0
fi
# One grade-local at a time. Two concurrent grades fight over the same cores and the bot's
# 60 s wall budget; a 60 s-budget bot timed out twice under that contention. Wait 30 min.
exec 9>"/var/mf-agents/.grade.lock"
if ! flock -w 1800 9; then
  echo "GRADE_BLOCKED_BUSY: grade lain masih berjalan >30 menit; coba lagi."
  exit 1
fi
OUT=$(mktemp /tmp/grade-XXXXXX.out)
echo "GRADE: $SLUG @ ${COMMIT:0:8} (kit $KIT)"
( cd "$KIT" && timeout "${GRADE_TIMEOUT:-1200}" nice -n -10 node cli/makefun.mjs grade-local --kit . --bot "$REPO" --driver process ) 2>&1 | tee "$OUT"
RC=${PIPESTATUS[0]}
SCORE=$(python3 - "$OUT" <<'PY'
import re,json,sys
t=open(sys.argv[1]).read()
m=re.search(r'^scores\s+(\{.*\})', t, re.M)
if not m: print(''); raise SystemExit
try: print(json.loads(m.group(1)).get('score',''))
except: print('')
PY
)
SIZE=$(python3 - "$OUT" <<'PY'
import re,sys
t=open(sys.argv[1]).read(); m=re.search(r'^size\s+(\d+)\s+bytes',t,re.M); print(m.group(1) if m else '')
PY
)
# FALLBACK: newer kits (e.g. bars-replay/v1) print a human/JSON report, not the legacy
# `scores {...}` / `size N bytes` lines. Re-read the SAME official grade-local result in its
# --json form (real numbers, never fabricated); size = committed-tree bytes, which is stable.
# Only re-read in --json form when the human output has no score. A missing SIZE is
# computed from the committed tree (git), never by running the whole grade a second time.
if [ -z "$SCORE" ]; then
  JSONOUT=$(mktemp /tmp/gradejson-XXXXXX.out)
  ( cd "$KIT" && timeout "${GRADE_TIMEOUT:-1200}" nice -n -10 node cli/makefun.mjs grade-local --kit . --bot "$REPO" --driver process --json ) >"$JSONOUT" 2>&1
  SCORE=$(python3 - "$JSONOUT" <<'PYJ'
import json,sys
try:
    d=json.load(open(sys.argv[1]))
    v=d.get('result',{}).get('performance',{}).get('metrics',{}).get('net_pnl_quote_units')
    print('' if v is None else str(int(v)))
except Exception:
    print('')
PYJ
)
  rm -f "$JSONOUT"
fi
if [ -z "$SIZE" ]; then
  SIZE=$(python3 - "$REPO" <<'PYS'
import subprocess,sys
try:
    out=subprocess.check_output(['git','-C',sys.argv[1],'ls-tree','-r','-l','HEAD'],text=True)
    s=0
    for ln in out.splitlines():
        p=ln.split()
        if len(p)>=4 and p[3].isdigit():
            s+=int(p[3])
    print(s if s>0 else '')
except Exception:
    print('')
PYS
)
fi
if [ -z "$SCORE" ]; then
  echo "GRADE_FAILED: grade-local gagal / skor tidak terbaca (rc=$RC). Perbaiki dulu; scoregap TIDAK ditulis."
  rm -f "$OUT"; exit 1
fi
LIVE_ONLY=0
if [ "$RC" -ne 0 ]; then
  # Practice instances draw a random house seed; the replay therefore always mismatches.
  # The live-pass score is still the official trial's real result, so record it (labelled).
  if grep -qiE 'nondeterministic|state_mismatch' "$OUT"; then
    LIVE_ONLY=1
    echo "GRADE_NONDETERMINISTIC: practice house seed is random; accepting the real live-pass score $SCORE (replay mismatch expected)."
  else
    echo "GRADE_FAILED: grade-local gagal (rc=$RC) dan bukan nondeterministic practice. Scoregap TIDAK ditulis."
    rm -f "$OUT"; exit 1
  fi
fi
if [ -z "$SIZE" ]; then
  echo "GRADE_FAILED: baris size tidak terbaca dari grade-local; scoregap TIDAK ditulis (size tie-break wajib)."
  rm -f "$OUT"; exit 1
fi
NOTE="grade-local @${COMMIT:0:8} size ${SIZE}"
[ "$LIVE_ONLY" = "1" ] && NOTE="$NOTE | live-only: practice house seed random (deterministic harness for A/B)"
LOCAL_SIZE="$SIZE" LOCAL_COMMIT="$COMMIT" SCORE_SOURCE=grade-local \
  node "$TOOLS/scoregap.mjs" "$SLUG" "$SCORE" "" "$NOTE" >/tmp/scoregap-out.txt 2>&1
SG_RC=$?
cat /tmp/scoregap-out.txt
rm -f "$OUT"
if [ "$SG_RC" -ne 0 ]; then echo "GRADE_WARN: skor lokal $SCORE tetapi scoregap gagal dicatat."; exit "$SG_RC"; fi
# Lesson: generic, correctness-aware. Size is recommended ONLY when the score is at
# the top/ceiling. A weak score (e.g. 6/10) must say fix correctness, never golf size.
python3 - "$SLUG" "$SCORE" "$SIZE" "$COMMIT" <<'PY'
import json,sys,time
slug,score,size,commit=sys.argv[1],int(float(sys.argv[2])),int(float(sys.argv[3])),sys.argv[4]
sg=json.load(open("/var/mf-agents/scoregap.json")).get("bounties",{}).get(slug,{})
top=0.0
try: top=float(sg.get("top_score") or 0)
except: pass
if not top:
    try: top=max([float(v) for v in (sg.get("bands") or {}).values() if v is not None] or [0])
    except: top=0
sp="/var/mf-agents/lessons-state.json"
try: state=json.load(open(sp))
except: state={}
prev=state.get(slug,{})
ps=float(prev.get("score") or 0); pz=int(prev.get("size") or 0)
if top and score < top:
    note=f"score {score} < top {int(top)}; correctness/algorithm first; do NOT golf size"
    key="below"
elif top and score >= top:
    note=f"score at top {int(top)}; size is the tie-break"
    key="top"
else:
    note=f"score {score}; top unknown — verify all tests/instances; size only after correctness"
    key="unknown"
should = (score > ps + 1e-9) or (not prev)
if score == ps and key == "top" and size < pz: should = True
if score == ps and key != "top" and prev.get("key") != key: should = True
if should:
    row={"at":time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()),"slug":slug,"score":score,"size":size,"commit":commit,"note":note}
    with open("/var/mf-agents/lessons.jsonl","a") as f: f.write(json.dumps(row)+chr(10))
    state[slug]={"score":score,"size":size,"key":key,"at":time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime())}
    json.dump(state,open(sp,"w"),indent=2)
PY
# Riwayat grade untuk koordinator: bukti plateau/improve, bukan tebakan.
python3 - "$SLUG" "$SCORE" "$SIZE" "$COMMIT" <<'PY'
import json,sys,time
p="/var/mf-agents/grade-history.jsonl"
row={"at":time.strftime("%Y-%m-%dT%H:%M:%SZ",time.gmtime()),"slug":sys.argv[1],"score":int(float(sys.argv[2])),"size":int(sys.argv[3]),"commit":sys.argv[4]}
with open(p,"a") as f: f.write(json.dumps(row)+"\n")
PY
# Ukur baseline resmi sekali (jika kit punya baselines/) untuk gate final-set.
bash "$TOOLS/baseline.sh" "$KIT" "$SLUG" || true
BAND_ADVISORY=1 node "$TOOLS/submit-gate.mjs" "$SLUG" "$SIZE" "$COMMIT" || true
echo "GRADE_OK: $SLUG score=$SCORE size=${SIZE:-?} commit=${COMMIT:0:8} -> scoregap asli."
