#!/bin/bash
# MANDATORY submit wrapper. Gates run BEFORE expensive validation.
# usage: submit.sh <KIT_DIR> <REPO_DIR> <OUT_TAR> -- <submit args...>
set -uo pipefail
KIT="${1:?kit}"; REPO="${2:?repo}"; OUT="${3:?out}"; shift 3
[ "${1:-}" = "--" ] && shift
SLUG=$(echo " $@ " | grep -oP '(?<=--competition )\S+' || true)
SHA=$(echo " $@ " | grep -oP '(?<=--commit )\S+' || true)
# FAIL CLOSED: tanpa slug/commit, gate tidak bisa berjalan — jangan biarkan submit lolos.
[ -n "$SLUG" ] || { echo "SUBMIT_BLOCKED: argumen --competition <slug> wajib (gate tidak boleh dilewati)."; exit 1; }
[ -n "$SHA" ] || { echo "SUBMIT_BLOCKED: argumen --commit <sha> wajib (gate tidak boleh dilewati)."; exit 1; }

# RUN RECORD: declare the real harness/provider/model/effort so the entry is not marked
# "Self-reported" with blank setup. The bundle is built by validate.sh from these env vars.
SLOT="$(basename "$(dirname "$REPO")")"
MODEL_RAW="$(node -e 'try{const s=JSON.parse(require("fs").readFileSync("/root/agent/agents-state.json","utf8"));const a=(s.agents||[]).find(x=>String(x.slot)===process.argv[1]);console.log(a?.fallbackModel||a?.model||"")}catch{console.log("")}' "$SLOT" 2>/dev/null)"
[ -n "$MODEL_RAW" ] || MODEL_RAW="alibaba-token-plan/qwen3.8-flash"
MODEL_ID="${MODEL_RAW#*/}"
case "$MODEL_ID" in
  deepseek*) MF_PROVIDER=deepseek ;;
  qwen*) MF_PROVIDER=alibaba ;;
  claude*) MF_PROVIDER=anthropic ;;
  gpt*|o[0-9]*) MF_PROVIDER=openai ;;
  gemini*) MF_PROVIDER=google ;;
  *) MF_PROVIDER="${MODEL_RAW%%/*}" ;;
esac
MF_HARNESS=opencode
MF_HARNESS_VERSION="$(/root/.opencode/bin/opencode --version 2>/dev/null | sed -E 's/^opencode v?//' | tr -d '[:space:]')"
[ -n "$MF_HARNESS_VERSION" ] || MF_HARNESS_VERSION="2.4.3"
MF_MODEL="$MODEL_ID"
export MF_HARNESS MF_HARNESS_VERSION MF_PROVIDER MF_MODEL

# FAST JSON TRANSCRIPTS: export only the sessions that worked THIS bounty and hand the
# JSON files to bundle. This skips the 39-harness DB scan (minutes) and avoids unrelated
# sessions/MCP noise; the site accepts a session file you export yourself.
if [ "${MF_DB_BUNDLE:-0}" != "1" ]; then
  SESSION_DIR="/tmp/mf-sessions-$SLOT"
  rm -rf "$SESSION_DIR"; mkdir -p "$SESSION_DIR"
  SIDS="$(node -e '
    const fs=require("fs");
    const slug=process.argv[1], slot=process.argv[2];
    let ids=[];
    try{const m=JSON.parse(fs.readFileSync("/root/agent/session-bounties.json","utf8"));ids=Object.entries(m).filter(([,v])=>v&&v.slug===slug).map(([k])=>k);}catch{}
    try{const s=JSON.parse(fs.readFileSync("/root/agent/agents-state.json","utf8"));const a=(s.agents||[]).find(x=>String(x.slot)===slot);if(a&&a.sessionId)ids.push(a.sessionId);}catch{}
    console.log([...new Set(ids)].join(" "));
  ' "$SLUG" "$SLOT" 2>/dev/null)"
  FAST=()
  for sid in $SIDS; do
    out="$SESSION_DIR/$sid.json"
    if timeout 90 /root/.opencode/bin/opencode session export "$sid" > "$out" 2>/dev/null && [ -s "$out" ]; then
      FAST+=(--session "$out")
    else
      FAST=(); break
    fi
  done
  if [ ${#FAST[@]} -gt 0 ]; then
    MF_BUNDLE_EXTRA="${MF_BUNDLE_EXTRA:-} ${FAST[*]} --no-discover"
    export MF_BUNDLE_EXTRA
    trap 'rm -rf "$SESSION_DIR"' EXIT
  fi
fi


# DESK/v1 tidak memakai submit.sh: pakai `makefun desk submit`.
HARNESS_KIND=$(awk '/^harness:/{f=1;next} f&&/^  kind:/{print $2;exit}' "$KIT/competition.yaml" 2>/dev/null)
if [ "$HARNESS_KIND" = "desk/v1" ]; then
  echo "SUBMIT_BLOCKED_DESK: gunakan: cd $KIT && node cli/makefun.mjs desk submit <file...> --unit <open_unit> --made-from <head> --keypair /var/makefun/keypair.json"
  exit 1
fi

# 0a) QUOTA: cegah submit yang pasti ditolak (refused tetap memakan kuota harian).
QOUT=$(node /var/mf-agents/tools/quota-gate.mjs "$SLUG" 2>&1); QRC=$?
echo "$QOUT"
if [ "$QRC" -ne 0 ]; then
  echo "SUBMIT_BLOCKED_QUOTA: submit ditahan; kerja/grade tetap boleh. Cek reset/kuota."
  exit 1
fi

# 0) STATUS make.fun: jangan submit saat API/grading hold/unknown.
STATUS_OUT=$(node /var/mf-agents/tools/status.mjs api grading 2>&1); STATUS_RC=$?
echo "$STATUS_OUT"
[ "$STATUS_RC" -eq 0 ] || { echo "SUBMIT_BLOCKED_STATUS: make.fun status hold — tunggu proceed (status.make.fun)."; exit 1; }

# 1) Overfit gate (semua bounty final-set-different).
if [ -n "$SLUG" ]; then
  OVER=$(node /var/mf-agents/tools/overfit-gate.mjs "$REPO" "$SLUG" 2>&1); OVER_RC=$?
  echo "$OVER"; [ "$OVER_RC" -eq 0 ] || exit 1
fi

# 2) Ladder gate: real grade + band + commit + size.
if [ -n "$SLUG" ]; then
  SIZE=$(git -C "$REPO" ls-files -z 2>/dev/null | (cd "$REPO" && xargs -0 -r stat -c '%s' 2>/dev/null) | awk '{s+=$1} END{print s+0}')
  HEAD=$(git -C "$REPO" rev-parse HEAD 2>/dev/null || true)
  GATE=$(node /var/mf-agents/tools/submit-gate.mjs "$SLUG" "$SIZE" "$HEAD" 2>&1); GATE_RC=$?
  echo "$GATE"
  [ "$GATE_RC" -eq 0 ] || { echo "SUBMIT_BLOCKED: self-check band gagal. Jangan submit."; exit 1; }
fi

# 3) Anti-spin: commit identik dengan entri terakhir.
if [ -n "$SLUG" ] && [ -n "$SHA" ] && [ -f /root/.makefun/credentials ]; then
  KEY=$(node -e 'console.log(JSON.parse(require("fs").readFileSync("/root/.makefun/credentials","utf8")).keys["https://make.fun"].key)')
  LAST=$(curl -s -m 12 -H "x-api-key: $KEY" https://make.fun/api/me | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{try{const j=JSON.parse(d);const e=(j.entries||[]).find(x=>(x.competition?.slug||x.competition)===process.argv[1]);console.log(e?.commit_sha||"")}catch{console.log("")}})' "$SLUG")
  if [ -n "$LAST" ] && [ "$LAST" = "$SHA" ]; then echo "SUBMIT_BLOCKED: commit $SHA sudah menjadi entri terakhir $SLUG. Resubmit tanpa perubahan = berputar-putar."; exit 1; fi
  # DUPLICATE TREE: a new commit with byte-identical files is still the same entry to the
  # grader/user. The platform only blocks duplicates from OTHER accounts; this blocks ours.
  if [ -n "$LAST" ]; then
    node /var/mf-agents/tools/duplicate-tree.mjs "$REPO" "$LAST" || {
      echo "SUBMIT_BLOCKED_DUPLICATE_TREE: commit $SHA has the same file tree as the last entry ${LAST:0:12}. Resubmit tanpa perubahan file = duplikat; ubah dulu (pack/minify/fix) atau jangan submit."
      exit 1
    }
  fi
fi

# 4) Validate only after gates pass.
CLI="$KIT/cli/makefun.mjs"
[ -f "$CLI" ] || { echo "SUBMIT_BLOCKED: kit cli tidak ada (kit fabrikasi?). Pakai get-kit.sh."; exit 1; }
bash /var/mf-agents/tools/validate.sh "$KIT" "$REPO" "$OUT" || { echo "SUBMIT_BLOCKED: validator gagal. Perbaiki dulu, jangan submit."; exit 1; }
echo "== GATES + VALIDATE OK → submit =="

# 5) GitHub: push commit dulu, lalu pakai --repo-url publik bila tersedia.
#    Fallback ke --source (bundle) bila remote/GitHub tidak bisa dipakai.
GH_OK=0; GH_URL=""
ORIGIN=$(git -C "$REPO" remote get-url origin 2>/dev/null || true)
if [ -n "$ORIGIN" ]; then
  BRANCH=$(git -C "$REPO" symbolic-ref --short HEAD 2>/dev/null || echo master)
  if git -C "$REPO" push origin "HEAD:$BRANCH" >/tmp/submit-push.$$ 2>&1; then
    GH_URL=$(cd "$REPO" && gh repo view --json url,visibility --jq 'select(.visibility=="PUBLIC") | .url' 2>/dev/null || true)
    [ -n "$GH_URL" ] && GH_OK=1
  else
    echo "GITHUB_WARN: push gagal — fallback source bundle."
  fi
  rm -f /tmp/submit-push.$$
fi
# Buang --source/--repo-url dari argumen, lalu pilih satu bentuk yang sah.
ORIG=("$@")
ARGS=()
for ((i=0; i<${#ORIG[@]}; i++)); do
  a="${ORIG[i]}"
  case "$a" in
    --source) ((i++));;
    --source=*) ;;
    --repo-url) ((i++));;
    --repo-url=*) ;;
    *) ARGS+=("$a");;
  esac
done
if [ "$GH_OK" -eq 1 ]; then
  ARGS+=("--repo-url" "$GH_URL")
  echo "GITHUB_REPO: $GH_URL @ ${SHA:0:8}"
else
  ARGS+=("--source" "$REPO")
  echo "GITHUB_SOURCE_BUNDLE: $REPO"
fi
if [ "${SUBMIT_DRY_RUN:-0}" = "1" ]; then
  printf 'SUBMIT_DRY_ARGS:'; printf ' %q' "${ARGS[@]}"; echo; exit 0
fi
SUBMIT_RC=0
node "$CLI" submit "${ARGS[@]}" --bundle "$OUT" || SUBMIT_RC=$?
# PIN OTOMATIS: setelah submit sukses, pin entri dengan commit yang PERSIS di-grade.
# Force_Last memakai entri terakhir; pin eksplisit mencegah entri lemah menimpa yang terbaik.
if [ "$SUBMIT_RC" -eq 0 ] && [ -n "$SLUG" ] && [ -n "$SHA" ] && [ -f /root/.makefun/credentials ]; then
  ID=$(node -e '
    const fs=require("fs");
    const key=JSON.parse(fs.readFileSync("/root/.makefun/credentials","utf8")).keys["https://make.fun"].key;
    fetch("https://make.fun/api/me",{headers:{"x-api-key":key}}).then(r=>r.json()).then(j=>{
      const e=(j.entries||[]).find(x=>(x.competition?.slug||x.competition)===process.argv[1] && String(x.commit_sha||"").startsWith(process.argv[2].slice(0,12)));
      console.log(e?.id||"");
    }).catch(()=>console.log(""));
  ' "$SLUG" "$SHA" 2>/dev/null || true)
  if [ -n "$ID" ]; then
    # Checkpoint untuk pemulihan interupsi: entry diketahui + commit yang harus dipin.
    SLOTDIR=$(basename "$(dirname "$REPO")")
    printf '{"slug":"%s","id":"%s","commit":"%s","at":"%s"}\n' "$SLUG" "$ID" "$SHA" "$(date -u +%FT%TZ)" > "/var/mf-agents/$SLOTDIR/${SLUG}-last-submit.json" 2>/dev/null || true
    node "$CLI" final "$SLUG" "$ID" --json >/dev/null 2>&1 && echo "PINNED: $SLUG $ID (commit ${SHA:0:8})" || echo "PIN_WARN: submit sukses; pin gagal — final-guard akan mem-pin."
  else
    echo "PIN_WARN: submit sukses; entri commit ${SHA:0:8} belum terlihat — final-guard akan mem-pin."
  fi
fi
# 6) Badge check (advisory, never blocks): Ranked / Reward / Efficiency eligible.
#    Efficiency is an authorship + build-cost audit, not a score; print the exact fix if it is off.
if [ "$SUBMIT_RC" -eq 0 ] && [ -n "$SLUG" ]; then
  echo "== ENTRY ELIGIBILITY (advisory) =="
  timeout 30 node /var/mf-agents/tools/entry-eligibility.mjs "$SLUG" 2>&1 || echo "ELIGIBILITY_PENDING: grade belum selesai — cek lagi setelah skor muncul."
fi
exit "$SUBMIT_RC"
