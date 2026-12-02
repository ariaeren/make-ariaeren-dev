#!/bin/bash
# Safe disk janitor. Removes crash dumps, old temp, oversized logs, package caches.
# Never touches /var/mf-agents active repos/kits or opencode sessions.
rm -rf /var/lib/apport/coredump/* /var/crash/* 2>/dev/null || true
find /tmp -maxdepth 1 -mindepth 1 -mmin +360 -exec rm -rf {} + 2>/dev/null || true
find /root/.pm2/logs -type f -size +50M -exec truncate -s 0 {} \; 2>/dev/null || true
USE=$(df --output=pcent / | tail -1 | tr -dc '0-9')
if [ "${USE:-0}" -ge 80 ]; then
  apt-get clean >/dev/null 2>&1 || true
  npm cache clean --force >/dev/null 2>&1 || true
fi
echo "$(date -u +%FT%TZ) disk $(df -h / | tail -1 | awk '{print $5" used, "$4" free"}')"
