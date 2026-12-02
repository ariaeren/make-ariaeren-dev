#!/usr/bin/env node
// Predict where a candidate (score,size) would rank on a live board, and print the exact
// size to beat for the next band. Use after packing, BEFORE submit:
//   node /var/mf-agents/tools/size-rank.mjs <slug> <main.ts-bytes> [score]
// For a score-saturated board (e.g. spreadsheet 1,000,000) rank is decided by SIZE.
import fs from "node:fs";

const [slug, sizeArg, scoreArg] = process.argv.slice(2);
if (!slug || !sizeArg) { console.error("usage: size-rank.mjs <slug> <size-bytes> [score]"); process.exit(2); }
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
async function jget(p) {
  try { const r = await fetch("https://make.fun" + p, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(20000) }); return r.ok ? await r.json() : null; } catch { return null; }
}
const comp = await jget(`/api/competitions/${encodeURIComponent(slug)}`);
const lb = await jget(`/api/competitions/${encodeURIComponent(slug)}/leaderboard`);
if (!comp || !lb) { console.error("BOARD_UNREADABLE"); process.exit(1); }
const entries = (lb.entries || []).filter(e => e.rank != null);
const scoreKey = lb.rank_key || "score";
const better = (lb.columns || []).find(c => c.key === scoreKey)?.sorting === "asc" ? "lower" : "higher";
const val = (e) => { const v = e.values?.[scoreKey] ?? e.values?.score ?? e.score; const n = Number(v); return Number.isFinite(n) ? n : null; };
const size = (e) => { const v = e.values?.size_bytes ?? e.size_bytes; const n = Number(v); return Number.isFinite(n) ? n : null; };
const paidPlaces = Number(comp.paidPlaces ?? comp.paid_places ?? 50) || 50;
const candScore = scoreArg != null ? Number(scoreArg) : null;
const candSize = Number(sizeArg);
const above = candScore == null ? [] : entries.filter(e => {
  const s = val(e); if (s == null) return false;
  if (better === "lower") return s < candScore || (s === candScore && (size(e) ?? 1e12) < candSize);
  return s > candScore || (s === candScore && (size(e) ?? 1e12) < candSize);
});
const predicted = candScore == null ? null : above.length + 1;
const mine = entries.find(e => e.you) || null;
const at = (rank) => entries.find(e => e.rank === rank) || null;
const top = at(1), paid = at(paidPlaces);
const fmt = (v) => v == null ? "?" : Number(v).toLocaleString("en-US");
console.log(`slug=${slug} metric=${scoreKey} better=${better} paid_places=${paidPlaces} board=${entries.length}`);
if (mine) console.log(`ours: rank #${mine.rank} score=${fmt(val(mine))} size=${fmt(size(mine))}B`);
if (candScore != null) console.log(`candidate: score=${fmt(candScore)} size=${fmt(candSize)}B -> predicted rank #${predicted}${predicted <= paidPlaces ? " (PAID)" : " (not paid)"}`);
console.log(`#1: score=${fmt(val(top))} size=${fmt(size(top))}B`);
console.log(`paid #${paidPlaces}: score=${fmt(val(paid))} size=${fmt(size(paid))}B`);
// Next size target: the smallest size at a better rank (for score-saturated boards).
if (candScore != null) {
  const betterRanks = [1, 5, 10, 20, 50].filter(r => r < (predicted ?? 1e9));
  for (const r of betterRanks.slice(-1)) {
    const e = at(r); if (!e) continue;
    const s = size(e);
    if (s != null) console.log(`NEXT: to reach top ${r} at the same score, size must be <= ${fmt(s)}B (currently ${fmt(candSize)}B, gap ${fmt(Math.max(0, candSize - s))}B).`);
  }
}
if (predicted != null && predicted > paidPlaces) {
  const s = size(paid);
  if (s != null) console.log(`BLOCK: size ${fmt(candSize)}B > paid cutoff ${fmt(s)}B; pack/code-golf before submit.`);
}