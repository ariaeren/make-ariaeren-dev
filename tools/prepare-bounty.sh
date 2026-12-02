#!/bin/bash
# Prepare bounty environment BEFORE agent builds. Model-independent.
# Usage: prepare-bounty.sh <slot> <slug>
# Output: prints a BUILD BRIEF that the launcher injects into the agent session.
set -uo pipefail
SLOT="${1:?slot}"; SLUG="${2:?slug}"
DIR="/var/mf-agents/$SLOT"
REPO="$DIR/$SLUG"
KIT="$DIR/${SLUG}-kit"
TOOLS="/var/mf-agents/tools"

# 1. Get kit (if not exists)
if [ ! -f "$KIT/kit.json" ]; then
  bash "$TOOLS/get-kit.sh" "$SLUG" "$KIT" >/dev/null 2>&1
fi
# FAIL CLOSED: jangan pernah bilang "environment READY" kalau kit resmi tidak ada.
if [ ! -f "$KIT/cli/makefun.mjs" ]; then
  echo "PREP_FAIL: kit resmi tidak tersedia untuk $SLUG ($KIT). Tidak ada BUILD BRIEF; coba lagi setelah opening/API pulih."
  exit 2
fi

# Per-bounty PLAN: never carry another bounty's plan into a new agent session.
if [ -f "$DIR/PLAN.md" ] && ! grep -q "$SLUG" "$DIR/PLAN.md"; then
  mv "$DIR/PLAN.md" "$DIR/PLAN.old-$(date -u +%Y%m%dT%H%M%SZ).md"
fi
if [ ! -f "$DIR/PLAN.md" ]; then
  cat > "$DIR/PLAN.md" <<EOF
# PLAN — $SLUG
- Current score: ?
- Target: rank 1 (paid places are the floor).
- Lever: ?
- Verify: bash /var/mf-agents/tools/verify-entry.sh <KIT> <REPO> before any submit.
- Submit only after verification passes; never golf size before the score is maxed.
EOF
fi

# 1b. DESK/v1 punya alur berbeda: join round, campaign repo di head, open finding.
#     Jangan git init repo normal — repo kerja adalah clone campaign.
HARNESS_KIND=$(awk '/^harness:/{f=1;next} f&&/^  kind:/{print $2;exit}' "$KIT/competition.yaml" 2>/dev/null)
DESK_CAMPAIGN_NAME=$(awk '/^harness:/{f=1;next} f&&/^  campaign:/{print $2;exit}' "$KIT/competition.yaml" 2>/dev/null)
if [ "$HARNESS_KIND" = "desk/v1" ]; then
  export DESK_CAMPAIGN="$DESK_CAMPAIGN_NAME"
  exec node "$TOOLS/desk-prepare.mjs" "$SLOT" "$SLUG" "$KIT" "$REPO"
fi

# 2. Create repo + git init + kit init (anchor). Anchor WAJIB ada; repo kosong
#    (init gagal sebelum opening) tidak boleh dilaporkan "siap".
mkdir -p "$REPO"
cd "$REPO"
if [ ! -d .git ]; then
  git init -q && git config user.email "agent@make.fun" && git config user.name "agent-$SLOT"
fi
if ! git rev-parse HEAD >/dev/null 2>&1; then
  node "$KIT/cli/makefun.mjs" init --license MIT --keypair /var/makefun/keypair.json >/tmp/prep-init-$$.log 2>&1 || {
    echo "PREP_FAIL: makefun init gagal (anchor belum ada): $(tail -n 2 /tmp/prep-init-$$.log | tr '\n' ' ')"; rm -f /tmp/prep-init-$$.log; exit 3;
  }
  git add -A >/dev/null 2>&1
  # Newer kit init already commits the anchor + LICENSE. "Nothing to commit" is success,
  # not a prep failure; verify the anchor is in HEAD below instead.
  git commit -qm "init" >/dev/null 2>&1 || true
fi
rm -f /tmp/prep-init-$$.log
# Pastikan anchor benar-benar ada di commit HEAD.
git ls-tree -r --name-only HEAD | grep -q '^\.makefun/' || { echo "PREP_FAIL: anchor .makefun tidak ada di HEAD."; exit 3; }

# RUN RECORD: bundle the exact builder instructions the new session runs under.
# The site will not mark the setup self-reported when the system prompt is uploaded.
mkdir -p "$REPO/.makefun"
if [ ! -f "$REPO/.makefun/system-prompt.md" ] && [ -f /root/.config/opencode/agent/makefun-builder.md ]; then
  cp /root/.config/opencode/agent/makefun-builder.md "$REPO/.makefun/system-prompt.md"
fi

# GitHub publik (best effort): repo_url dibutuhkan banyak bounty. Jangan gagalkan
# prepare jika GitHub sedang down; submit.sh punya fallback source bundle.
REPO_URL=""
if [ "${GITHUB_ENABLE:-1}" != "0" ]; then
  # Focus can put the same slug on several slots; a per-slot suffix keeps each entry's
  # public repo distinct instead of colliding on one name.
  GOUT=$(MF_REPO_SUFFIX="-s$SLOT" node "$TOOLS/github.mjs" "$REPO" "$SLUG" 2>&1); GRC=$?
  if [ "$GRC" -eq 0 ]; then
    REPO_URL=$(printf '%s' "$GOUT" | sed -n 's/.*"url":"\([^"]*\)".*/\1/p')
    echo "GITHUB_OK: $REPO_URL"
  else
    echo "GITHUB_WARN: github belum siap — submit akan fallback ke source bundle. $(printf '%s' "$GOUT" | tail -n 1)"
  fi
fi

# 3. Read requirements → determine what to build
BRIEF=""
if [ -f "$KIT/competition.yaml" ]; then
  SUMMARY=$(grep -m1 "summary:" "$KIT/competition.yaml" | sed 's/.*summary: *//' | head -c 200)
  BRIEF="$SUMMARY"
fi

# 4. Determine entrypoint type
ENTRY="main.ts"
if grep -q "python\|main.py" "$KIT/competition.yaml" 2>/dev/null; then ENTRY="main.py"; fi

# 4b. Compact repo map + lessons (navigation instead of whole-repo reads).
CTX=$(node "$TOOLS/agent-context.mjs" "$SLUG" "$REPO" "$SLOT" 2>/dev/null || true)
[ -n "$CTX" ] && echo "$CTX"
INTEL=$(node "$TOOLS/competitor-intel.mjs" "$SLUG" "$SLOT" 2>/dev/null || true)
[ -n "$INTEL" ] && echo "$INTEL"
SKILL=$(node "$TOOLS/skill-context.mjs" "$SLUG" "$SLOT" 2>/dev/null || true)
[ -n "$SKILL" ] && echo "$SKILL"

# 5. Output build brief
cat << EOF
BUILD BRIEF (environment READY, no exploration needed):
  Repo: $REPO (git initialized, anchor set)
  Kit: $KIT (official, verified)
  Entrypoint: $REPO/$ENTRY
  Peta   : /var/mf-agents/$SLOT/$SLUG-map.md
  Lesson : /var/mf-agents/$SLOT/$SLUG-lessons.md
  Opponent: /var/mf-agents/$SLOT/$SLUG-intel.md
  Skill   : /var/mf-agents/$SLOT/$SLUG-skills.md
  Task: $BRIEF
  Grade: bash $TOOLS/grade.sh $KIT $REPO   # WAJIB: commit dulu; menulis scoregap asli (score+size+commit)
  Validate: bash $TOOLS/validate.sh $KIT $REPO $REPO/out.tar.gz
  GitHub: ${REPO_URL:-belum tersedia (fallback source bundle)}
  Submit: bash $TOOLS/submit.sh $KIT $REPO $REPO/out.tar.gz -- --competition $SLUG --commit \$(cd $REPO && git rev-parse HEAD) --title "Entry" --keypair /var/makefun/keypair.json
  (submit.sh otomatis push + memakai --repo-url publik bila tersedia)

YOUR JOB: read /var/mf-agents/criteria/$SLUG.md ONCE, then edit the existing $ENTRY (write/edit) and make it EXCELLENT. Commit, run grade.sh, check BAND_GATE, submit only if the band is reached.
DO NOT: get-kit ulang, git init ulang, ls/read other dirs, whoami, curl, explore. Everything is READY.
FIRST READ: /var/mf-agents/criteria/$SLUG.md (once). Then write/edit $REPO/$ENTRY.
EOF
