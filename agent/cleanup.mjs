#!/usr/bin/env node
// Safe log/temp cleanup (cron). NEVER touches repos, kits, claims, bundles, or state.
// Only caps oversized logs and prunes stale temp artifacts.
import fs from "node:fs";
import path from "node:path";

const ROOT = "/root/agent";
let freed = 0;

function capLog(p, maxBytes) {
  try {
    const st = fs.statSync(p);
    if (st.size <= maxBytes) return;
    const fd = fs.openSync(p, "r");
    const keep = Math.min(st.size, Math.floor(maxBytes / 2));
    const buf = Buffer.alloc(keep);
    fs.readSync(fd, buf, 0, keep, st.size - keep);
    fs.closeSync(fd);
    // keep whole lines: drop a possible partial first line
    const nl = buf.indexOf(0x0a);
    const data = nl >= 0 ? buf.slice(nl + 1) : buf;
    fs.writeFileSync(p, data);
    freed += st.size - data.length;
  } catch {}
}

// log caps
capLog(`${ROOT}/activity.jsonl`, 2_000_000);
capLog(`${ROOT}/cleanup.log`, 200_000);
capLog(`${ROOT}/disk-janitor.log`, 200_000);
capLog(`${ROOT}/opencode-clean.log`, 200_000);
for (const s of [1, 2, 3, 4]) capLog(`${ROOT}/slots/slot-${s}.log`, 3_000_000);

// prune stale opencode shell outputs (>2h)
function pruneDir(dir, olderThanMs, match) {
  let entries;
  try { entries = fs.readdirSync(dir); } catch { return; }
  const now = Date.now();
  for (const name of entries) {
    if (match && !match(name)) continue;
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (now - st.mtimeMs < olderThanMs) continue;
      if (st.isDirectory()) {
        const sz = dirSize(p);
        fs.rmSync(p, { recursive: true, force: true });
        freed += sz;
      } else {
        freed += st.size;
        fs.unlinkSync(p);
      }
    } catch {}
  }
}
function dirSize(p) {
  let total = 0;
  try {
    for (const e of fs.readdirSync(p, { withFileTypes: true })) {
      const fp = path.join(p, e.name);
      try { total += e.isDirectory() ? dirSize(fp) : fs.statSync(fp).size; } catch {}
    }
  } catch {}
  return total;
}

pruneDir("/root/.local/share/opencode/shell/global", 2 * 36e5);
pruneDir("/tmp", 36e5, n => /^(makefun-(check|grade|bundle)-|practice_out|grader_full$|nikit$|k2$|kit$)/.test(n));
// apport crash dumps are always safe to remove
pruneDir("/var/lib/apport/coredump", 0);

console.log(`cleanup ${new Date().toISOString()} freed ${(freed / 1e6).toFixed(1)} MB`);