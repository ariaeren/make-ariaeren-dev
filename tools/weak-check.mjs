#!/usr/bin/env node
// Print the live WEAK/COMPETITIVE/WINNER self-check for a claimed bounty.
// Run this BEFORE submit; WEAK = do not spend quota, fix the lever first.
// usage: weak-check.mjs <slug> [slot]
import fs from "node:fs";

const [slug, slotArg] = process.argv.slice(2);
if (!slug) { console.error("usage: weak-check.mjs <slug> [slot]"); process.exit(2); }
const MF = "/var/mf-agents";
function intel() {
  const slots = slotArg ? [slotArg] : ["1", "2", "3", "4"];
  for (const s of slots) {
    try { return { slot: s, text: fs.readFileSync(`${MF}/${s}/${slug}-intel.md`, "utf8") }; } catch {}
  }
  return null;
}
const it = intel();
if (!it) { console.error(`NO_INTEL: ${slug}`); process.exit(2); }
const n = (re) => { const m = new RegExp(re).exec(it.text); return m ? Number(m[1]) : null; };
const s = (re) => { const m = new RegExp(re).exec(it.text); return m ? m[1].trim() : null; };
let weak = n("weak=([01])");
let position = s("position=([A-Z]+)") || "?";
const rank = n("our_rank=(\\d+)");
const score = n("our_score=([0-9.]+)");
const localBest = n("local_best=([0-9.]+)");
const cut = n("cut_tier_score=([0-9.]+)");
const paid = n("paid_tier_score=([0-9.]+)");
const top1 = n("top1=([0-9.]+)");
const paidPlaces = n("paid_places=(\\d+)");
const ourSize = n("our_size=(\\d+)");
const paidSize = n("paid_size=(\\d+)");
const topSize = n("top1_size=(\\d+)");
const saturated = n("score_saturated=([01])") === 1;
const reasons = s("weak_reasons=([^\\n]*)") || "-";
// Judge/hidden boards often have no intel rank line; fall back to rank-monitor.json.
let effRank = rank, effScore = score, effPaidPlaces = paidPlaces;
try {
  const rm = JSON.parse(fs.readFileSync("/root/agent/rank-monitor.json", "utf8"));
  const b = (rm.bounties || []).find(x => x.slug === slug);
  if (b) {
    effRank = effRank ?? b.rank ?? null;
    effScore = effScore ?? b.ourScore ?? null;
    effPaidPlaces = effPaidPlaces ?? b.paidPlaces ?? null;
  }
} catch {}
if (position === "?" && effRank != null) {
  position = effRank === 1 ? "WINNER" : (effPaidPlaces != null && effRank <= effPaidPlaces) ? "COMPETITIVE" : "WEAK";
  if (weak == null) weak = position === "WEAK" ? 1 : 0;
}
const fmt = (v) => v == null ? "?" : Number(v).toLocaleString("en-US");
console.log(`slug=${slug} position=${position} weak=${weak === 1 ? "YES" : weak === 0 ? "no" : "?"}`);
console.log(`score: board=${fmt(score)} best=${fmt(localBest)} cut=${fmt(cut)} paid=${fmt(paid)} #1=${fmt(top1)}`);
console.log(`rank=${effRank ?? "?"} paid_places=${effPaidPlaces ?? "?"} size: ours=${fmt(ourSize)}B paid=${fmt(paidSize)}B #1=${fmt(topSize)}B${saturated ? " (score saturated: size is the lever)" : ""}`);
if (weak === 1) {
  console.log(`WEAK: ${reasons}`);
  if (cut != null && localBest != null) console.log(`NEXT: gain ${fmt(Math.max(0, cut - localBest))} more score to reach cut ${fmt(cut)}; do NOT submit below it.`);
  if (paidSize != null && ourSize != null) console.log(`NEXT: shrink ${fmt(Math.max(0, ourSize - paidSize))}B to reach paid size ${fmt(paidSize)}B.`);
  process.exit(0);
}
console.log(`OK: ${position}. Submit only if the candidate is not worse than best and passes the gate.`);