#!/usr/bin/env node
// Local pre-submit quota gate: prevents refused submissions from consuming daily quota.
import fs from "node:fs";
import { classifyQuota } from "/var/mf-agents/tools/quota-policy.mjs";
const slug = process.argv[2];
if (!slug) { console.error("usage: quota-gate.mjs <slug>"); process.exit(4); }
const key = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
if (!key) { console.log("QUOTA_BLOCKED_API: credentials tidak ada"); process.exit(4); }
let q;
try {
  const r = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}/quota`, { headers: { Accept: "application/json", "x-api-key": key }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  q = await r.json();
} catch (e) {
  console.log(`QUOTA_BLOCKED_API: quota ${slug} tidak terbaca (${String(e.message || e).slice(0, 80)}).`);
  process.exit(4);
}
if (q?.blind_round_slot?.available === true) { console.log(`QUOTA_OK: ${slug} blind round slot tersedia.`); process.exit(0); }
const c = classifyQuota(q);
if (c.state === "total") {
  console.log(`QUOTA_BLOCKED_TOTAL: ${slug} total/hard habis (total_left=${c.totalLeft}, hard_left=${c.hardLeft}).`);
  process.exit(2);
}
if (c.state === "daily") {
  console.log(`QUOTA_BLOCKED_DAILY: ${slug} kuota harian habis (reset ${q?.day?.resets_at || "?"}); submit ditahan, kerja/grade tetap boleh.`);
  process.exit(3);
}
if (c.state === "unknown") {
  console.log(`QUOTA_BLOCKED_UNKNOWN: ${slug} can_submit=false tetapi bukan kuota harian/total (day_left=${c.dayLeft ?? "?"}, total_left=${c.totalLeft ?? "?"}).`);
  process.exit(5);
}
console.log(`QUOTA_OK: ${slug} entries_left=${q?.entries_left ?? "?"} day_left=${q?.day?.left ?? "?"}.`);
process.exit(0);
