#!/usr/bin/env node
// Compact opponent intelligence: what the top of the board did, what score/size to beat.
import fs from "node:fs";
const [slug, slot] = process.argv.slice(2);
if (!slug) { console.error("usage: competitor-intel.mjs <slug> [slot]"); process.exit(1); }
const MF = "/var/mf-agents";
const key = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
async function get(p) { try { const r = await fetch("https://make.fun" + p, { headers: { Accept: "application/json", "x-api-key": key }, signal: AbortSignal.timeout(20000) }); return r.ok ? await r.json() : null; } catch { return null; } }
const compDoc = await get(`/api/competitions/${encodeURIComponent(slug)}`);
const cc = compDoc?.competition || compDoc || {};
const board = await get(`/api/competitions/${encodeURIComponent(slug)}/leaderboard`);
const entries = (board?.entries || []).filter(e => e.rank != null);
const scoreKey = board?.rank_key || board?.columns?.[0]?.key || cc.scoreColumn?.key || "score";
const better = board?.columns?.find(c => c.key === scoreKey)?.sorting === "asc" ? "lower" : (cc.scoreColumn?.better || "higher");
const val = (e, k) => { const v = e.values?.[k] ?? e.values?.score ?? e.score; const n = Number(v); return Number.isFinite(n) ? n : null; };
const top = entries.slice(0, 10).map(e => ({ rank: e.rank, score: val(e, scoreKey), size: Number(e.values?.size_bytes ?? e.values?.bytes ?? e.bytes ?? 0) || null, title: String(e.title || "").slice(0, 90), repo: e.repo_url || null }));
const at = (r) => { const e = entries.find(x => x.rank === r); return e ? { rank: r, score: val(e, scoreKey), size: Number(e.values?.size_bytes ?? e.values?.bytes ?? e.bytes ?? 0) || null } : null; };
const bands = [1, 5, 10, 20, 50, 100, 500].map(at).filter(Boolean);
const me = await get("/api/me");
const myIds = new Set((me?.entries || []).filter(e => (e.competition?.slug || e.competition) === slug).map(e => e.id));
const myBoard = entries.filter(e => myIds.has(e.submission_id)).sort((a, b) => a.rank - b.rank)[0] || null;
const sg = (() => { try { return JSON.parse(fs.readFileSync(`${MF}/scoregap.json`, "utf8")).bounties?.[slug] || null; } catch { return null; } })();
const local = sg?.best_local ?? sg?.local_score ?? null;
const topScore = bands.find(b => b.rank === 1)?.score ?? null;
const gap = local != null && topScore != null && topScore !== 0 ? (better === "lower" ? ((local - topScore) / Math.abs(topScore)) * 100 : ((topScore - local) / Math.abs(topScore)) * 100) : null;
const lines = [];
lines.push(`# Opponent intel — ${slug}`);
const PAID_PLACES = Math.max(1, Number(cc.paidPlaces || cc.paid_places || 0) || 50);
lines.push(`metric=${scoreKey} better=${better} field=${cc.submissionCount ?? board?.entries?.length ?? "?"} deadline=${cc.deadline || "?"}`);
lines.push(`paid_places=${PAID_PLACES}`);
if (local != null) lines.push(`local_best=${local}${sg?.best_size != null ? ` size=${sg.best_size}` : ""} top1=${topScore ?? "?"} gap=${gap == null ? "?" : gap.toFixed(1) + "%"}`);
lines.push("");
lines.push("## What the top did");
for (const t of top) lines.push(`#${t.rank} score=${t.score ?? "?"}${t.size ? ` size=${t.size}` : ""} — ${t.title}${t.repo ? ` — ${t.repo}` : ""}`);
// Practice-cache detector: if the top of the PRACTICE board is a lookup/cache entry, that
// score is a mirage whenever the final set is drawn later. The dashboard must not present
// it as a real "#1 target" (it would tell the owner we are 7% from a score that is 0 on the final).
const cacheTop = top.slice(0, 3).some(t => /practice[- ]?cache|practice[- ]?optimal|lookup|precomputed|bigint|memoris/i.test(String(t.title || "")));
lines.push(`practice_cache_top=${cacheTop ? 1 : 0}`);
lines.push("");
lines.push("## Bars to beat");
for (const b of bands) lines.push(`rank ${b.rank}: score=${b.score ?? "?"}${b.size ? ` size=${b.size}` : ""}`);
const sizes = top.map(t => t.size).filter(Boolean).sort((a, b) => a - b);
if (sizes.length) lines.push(`top10 size: min=${sizes[0]} median=${sizes[Math.floor(sizes.length / 2)]} max=${sizes[sizes.length - 1]}`);
if (myBoard) {
  const ourRank = myBoard.rank;
  // Owner cares about the three badges on the entry page: Ranked / Reward eligible / Efficiency
  // eligible. They come from the same board row, so record them for the dashboard + coordinator.
  lines.push(`our_prize_eligible=${myBoard.prize_eligible === true ? 1 : myBoard.prize_eligible === false ? 0 : "?"}`);
  lines.push(`our_efficiency_eligible=${myBoard.efficiency_eligible === true ? 1 : myBoard.efficiency_eligible === false ? 0 : "?"}`);
  const er = (myBoard.reasons || []).join(",");
  lines.push(`our_eligibility_reasons=${er || "-"}`);
  const targetRank = Math.max(1, ourRank - 100);
  const targetEntry = entries.find(e => e.rank === targetRank);
  const targetScore = targetEntry ? val(targetEntry, scoreKey) : null;
  const ourScore = val(myBoard, scoreKey);
  lines.push("");
  lines.push("## Overtake 100 ranks");
  lines.push(`our_rank=${ourRank} our_score=${ourScore ?? "?"} target_rank=${targetRank}${targetScore != null ? ` target_score=${targetScore}` : ""}`);
  if (targetScore != null && ourScore != null) {
    const delta = better === "lower" ? ourScore - targetScore : targetScore - ourScore;
    lines.push(`beat target by: ${delta >= 0 ? "+" : ""}${delta} (${better === "lower" ? "lower" : "higher"} is better) — one algorithm leap, not a cosmetic tweak.`);
  }
  lines.push("If overtaken, do not give up or repeat the same attempt: find the score at rank-100 and design one jump that clears it.");
  // FLOOR = the competition's real paid places (API paidPlaces), NOT a hardcoded 50.
  // A 10-place bounty pays top 10 only; a 50-place one pays 50. Targeting 50 on a 10-place
  // bounty "succeeds" at a rank that pays nothing.
  const paidPlaces = PAID_PLACES;
  const tierRank = ourRank > paidPlaces ? paidPlaces : ourRank > 10 ? 10 : ourRank > 5 ? 5 : ourRank > 2 ? 2 : 1;
  const tierEntry = entries.find(e => e.rank === tierRank);
  const tierScore = tierEntry ? val(tierEntry, scoreKey) : null;
  lines.push(`paid_places=${paidPlaces}`);
  lines.push(`paid_tier_rank=${tierRank}${tierScore != null ? ` paid_tier_score=${tierScore}` : ""}`);
  if (tierScore != null && ourScore != null) {
    const d2 = better === "lower" ? ourScore - tierScore : tierScore - ourScore;
    lines.push(`paid_tier_delta=${d2 >= 0 ? "+" : ""}${d2} — this is the next PAID band; clear this before chasing #1.`);
  }
  // SIZE TIE-BREAK: when many entries share the top score, size is the only rank lever.
  // Emit the live thresholds so the worker knows exactly what to beat (not a stale rank-1 size).
  const sizeOf = (e) => { const n = Number(e?.values?.size_bytes ?? e?.size_bytes ?? 0); return Number.isFinite(n) && n > 0 ? n : null; };
  const ourSize = sizeOf(myBoard);
  const paidEntry = entries.find(e => e.rank === paidPlaces);
  const paidSize = sizeOf(paidEntry);
  const topEntry = entries.find(e => e.rank === 1);
  const topSize = sizeOf(topEntry);
  const nextRank = ourRank > paidPlaces ? paidPlaces : ourRank > 10 ? 10 : ourRank > 5 ? 5 : ourRank > 2 ? 2 : 1;
  const nextEntry = entries.find(e => e.rank === nextRank);
  const nextSize = sizeOf(nextEntry);
  const saturated = ourScore != null && topScore != null && Number(ourScore) >= Number(topScore);
  lines.push(`our_size=${ourSize ?? "?"} paid_size=${paidSize ?? "?"} top1_size=${topSize ?? "?"} next_size=${nextSize ?? "?"} next_rank=${nextRank}`);
  lines.push(`score_saturated=${saturated ? 1 : 0}${saturated ? " — size is the rank lever: submit only at or below the paid cutoff; pack first (node /var/mf-agents/tools/pack/pack.mjs), then size-rank.mjs" : ""}`);
  if (saturated && ourSize != null && paidSize != null && ourSize > paidSize) {
    lines.push(`SIZE_GAP: our ${ourSize}B > paid cutoff ${paidSize}B by ${ourSize - paidSize}B. Brotli-pack before submitting; micro-golf alone is slower.`);
  }
  // PRACTICE CUT: a final-place gate, not the money. Parse the criteria's "N entrants
  // highest on the practice board"; fallback 46. Submitting at the cut only qualifies you.
  let cutRank = 46;
  try {
    const crit = ["md", "json"].map(x => { try { return fs.readFileSync(`${MF}/criteria/${slug}.${x}`, "utf8"); } catch { return ""; } }).join("\n");
    const m = /(\d+)\s+entrants?\s+highest on the practice board/i.exec(crit) || /the\s+(\d+)\s+(?:best|highest)[^.]{0,60}practice/i.exec(crit);
    if (m) cutRank = Number(m[1]);
  } catch {}
  let cutScore = null;
  if (cutRank > paidPlaces) {
    const cutEntry = entries.find(e => e.rank === cutRank);
    cutScore = cutEntry ? val(cutEntry, scoreKey) : null;
    lines.push(`cut_tier_rank=${cutRank}${cutScore != null ? ` cut_tier_score=${cutScore}` : ""} — qualification only; money starts at top${paidPlaces}.`);
  }
  // WEAK SELF-CHECK: the worker must know when its own entry is weak before it submits.
  // This is data, not a gate: WEAK means "do not spend quota; fix the lever first".
  const bestNow = Math.max(Number(ourScore ?? 0), Number(local ?? 0));
  const weakReasons = [];
  if (cacheTop) {
    // practice-cache top: cut/paid practice scores are not the final target; don't cry weak.
  } else {
    if (!saturated && cutScore != null && bestNow > 0 && bestNow < cutScore) weakReasons.push(`score ${bestNow} < cut ${cutScore} by ${cutScore - bestNow}`);
    if (!cutScore && tierScore != null && bestNow > 0 && bestNow < tierScore) weakReasons.push(`score ${bestNow} < paid ${tierScore} by ${tierScore - bestNow}`);
    if (ourRank != null && ourRank > paidPlaces) weakReasons.push(`rank #${ourRank} > paid top${paidPlaces}`);
    if (saturated && ourSize != null && paidSize != null && ourSize > paidSize) weakReasons.push(`size ${ourSize}B > paid cutoff ${paidSize}B by ${ourSize - paidSize}B`);
  }
  const weak = !cacheTop && weakReasons.length > 0;
  const position = cacheTop ? "GENERAL" : ourRank === 1 ? "WINNER" : !weak ? "COMPETITIVE" : "WEAK";
  lines.push(`weak=${weak ? 1 : 0} position=${position} local_best=${local ?? "?"} weak_reasons=${weakReasons.join("; ") || "-"}`);
}
lines.push("");
lines.push("## How to think");
lines.push("- Find the ONE decisive lever the top uses; do not copy cosmetics.");
lines.push("- If our score is far below the bar, change algorithm/approach; a small tweak is not enough.");
lines.push("- Practice-vs-final: beat the general bar, not cache titles.");
lines.push("- For judge bounties: study the top titles' tone, specificity, and length.");
const dir = slot ? `${MF}/${slot}` : MF;
try { fs.mkdirSync(dir, { recursive: true }); } catch {}
const out = `${dir}/${slug}-intel.md`;
fs.writeFileSync(out, lines.join("\n") + "\n");
console.log(`COMPETITOR_INTEL: ${out} top=${topScore ?? "?"} local=${local ?? "?"} gap=${gap == null ? "?" : gap.toFixed(1) + "%"}`);
console.log(`Top: ${top.slice(0, 3).map(t => `#${t.rank} ${t.score}`).join(" · ")}`);
