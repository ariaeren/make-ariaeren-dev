#!/usr/bin/env bash
# Disk janitor (cron, low priority). Caps logs, prunes stale temp + crash dumps +
# stopped containers, writes status. NEVER deletes /var/mf-agents repos/kits/bundles
# (those are managed by the claim-aware cleanup automation).
set -u
ROOT=/root/agent
STATUS="$ROOT/disk-janitor-status.json"

pct=$(df / | awk 'NR==2{gsub("%","",$5);print $5}')
[ -z "$pct" ] && pct=0

# stale temp grading artifacts (>1h)
find /tmp -maxdepth 1 \( -name 'makefun-check-*' -o -name 'makefun-grade-*' -o -name 'makefun-bundle-*' -o -name 'practice_out*' \) -mmin +60 -exec rm -rf {} + 2>/dev/null

# crash dumps always safe (apport reports and coredumps can be hundreds of MB)
rm -f /var/lib/apport/coredump/core.* 2>/dev/null
rm -f /var/crash/*.crash 2>/dev/null

# old opencode shell outputs (>2h)
find "$ROOT/../.local/share/opencode/shell/global" -type f -mmin +120 -delete 2>/dev/null

# stopped docker containers older than 2h (grade-local containers are short-lived)
docker container prune -f --filter "until=2h" >/dev/null 2>&1

# Package/browser caches are regenerable and the usual cause of a slow creep to 90%.
# Clean them only when the disk is actually tight, so normal installs stay fast.
if [ "$pct" -ge 80 ]; then
  npm cache clean --force >/dev/null 2>&1 || true
  apt-get clean >/dev/null 2>&1 || true
fi
if [ "$pct" -ge 88 ]; then
  # headless_shell is what the dashboard/agents use for screenshots; the full browser
  # and the old chrome-for-testing cache are optional and can be re-fetched.
  rm -rf /root/.cache/google-chrome-for-testing-headless 2>/dev/null || true
  rm -rf /root/.cache/ms-playwright/chromium-1255 2>/dev/null || true
fi

# log caps
/usr/bin/node "$ROOT/cleanup.mjs" >> "$ROOT/cleanup.log" 2>&1

alert=false
[ "$pct" -ge 85 ] && alert=true
cat > "$STATUS" <<EOF
{"updated":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","diskPct":$pct,"alert":$alert}
EOF
echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) disk ${pct}% alert=${alert}" >> "$ROOT/disk-janitor.log"