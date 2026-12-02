#!/usr/bin/env node
// Score-gap tracker: record local grade score vs the field top, so rank-1 iteration is measurable.
// usage: node scoregap.mjs <slug> <local_score> [top_score] [note]
// Writes /var/mf-agents/scoregap.json. Fetches contest phase (placements_held/deadline) + leaderboard top.
import fs from "node:fs";
const OUT = "/var/mf-agents/scoregap.json";
const API = "https://make.fun";
const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
async function jget(p) {
  try {
    const r = await fetch(API + p, { headers: { Accept: "application/json", "User-Agent": "mf-scoregap/1.0" }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
const [slug, localStr, topStr, note, betterArg] = process.argv.slice(2);
if (!slug || localStr == null) { console.error("usage: scoregap.mjs <slug> <local_score> [top_score] [note] [lower|higher]"); process.exit(1); }
const local = Number(localStr);
const j = readJSON(OUT, { updated: null, bounties: {} });
const contest = await jget(`/api/competitions/${encodeURIComponent(slug)}`);
// Guard: slug HARUS kompetisi nyata. Slug karangan (mis. "news-image-2026-11-30") dulu
// ikut tertulis dan menghasilkan baris duplikat di UI. Tolak keras.
if (!contest || !contest.slug && !contest.competition) { console.error(`SKIP: '${slug}' bukan kompetisi make.fun yang valid (API menolak). Pakai slug persis dari claims/portfolio.`); process.exit(1); }
const canonical = contest.slug || slug; // kunci SELALU slug kanonik dari API — cegah kunci ganda salah-ketik
const prev = j.bounties[canonical] || { iterations: 0, best_local: null, top_score: null };
// Guard: Growth/Writing/judge bounties have NO deterministic local metric. Don't record fake scores.
const cat = String(contest?.category || "").toLowerCase();
// Skip banned slugs
try { const b=JSON.parse(fs.readFileSync("/var/mf-agents/banned-slugs.json","utf8")); if(b[slug]){console.log("SKIP: "+slug+" is banned.");process.exit(0);} } catch {}
if (["growth", "writing"].includes(cat)) {
  console.log(`SKIP: ${slug} is ${cat} (judge-based). No local metric — rank determined by AI judge at finalize. Scoregap not applicable.`);
  process.exit(0);
}
const board = await jget(`/api/competitions/${encodeURIComponent(slug)}/leaderboard`);
const entries = board?.entries || [];
// Skor di posisi band: untuk submit gate (naik 100→50→20→5→1, bukan merangkak).
const scoreKey = contest?.scoreColumn?.key || board?.score?.key || "score";
const bandScores = {}; const bandSizes = {};
const scored = entries.map(e => ({ rank: Number(e.rank), score: Number(e.values?.[scoreKey] ?? e.values?.score ?? e.score) }))
  .filter(x => Number.isFinite(x.rank) && Number.isFinite(x.score));
for (const r of [1, 5, 20, 50, 100, 500]) {
  const hit = scored.find(x => x.rank === r);
  if (hit) bandScores[r] = hit.score;
  const raw = entries.find(x => Number(x.rank) === r);
  const sz = Number(raw?.values?.size_bytes ?? raw?.size_bytes);
  if (Number.isFinite(sz)) bandSizes[r] = sz;
}
// Preserve previous top if the board hides scores (dev phase) and no top passed.
const topScore = topStr != null && topStr !== "" ? Number(topStr) : (bandScores[1] ?? entries.find(e => e.score != null)?.score ?? prev.top_score ?? null);
const field = contest?.submissionCount ?? null;
const phase = board?.phase || contest?.phase || {};
// Metric direction: explicit arg > API > inference (time/speed metrics are LOWER-is-better).
function inferBetter(sl, title) {
  const s = (sl + " " + (title || "")).toLowerCase();
  if (/diff-speed|faster|cpu|latency|duration|elapsed|runtime|speed|time-/.test(s)) return "lower";
  return "higher";
}
const better = (betterArg === "lower" || betterArg === "higher") ? betterArg
  : (contest?.scoreColumn?.better || board?.score?.better || inferBetter(slug, contest?.title));

const bestLocal = prev.best_local == null ? local : (better === "lower" ? Math.min(prev.best_local, local) : Math.max(prev.best_local, local));
// SIZE TIE-BREAK: simpan size terkecil yang mencapai skor terbaik. Grade dengan skor lebih
// buruk tidak boleh menimpa; skor sama dengan size lebih besar tidak menang tie-break.
const localSize = process.env.LOCAL_SIZE ? Number(process.env.LOCAL_SIZE) : (prev.local_size ?? null);
const isBetter = prev.best_local == null || (better === "lower" ? local < prev.best_local : local > prev.best_local);
const isEqual = prev.best_local != null && local === prev.best_local;
const prevBestSize = prev.best_size ?? prev.local_size ?? null;
const bestSize = localSize == null ? prevBestSize
  : isBetter ? localSize
  : isEqual ? (prevBestSize == null ? localSize : Math.min(prevBestSize, localSize))
  : prevBestSize;
// The commit that actually owns the best score/size. The latest grade may be a worse or
// larger commit (e.g. a docs-only commit); the gate/test must validate the BEST entry.
const winsSize = isEqual && (prevBestSize == null || (localSize != null && localSize <= prevBestSize));
const bestCommit = (isBetter || winsSize)
  ? (process.env.LOCAL_COMMIT || prev.best_commit || prev.commit || null)
  : (prev.best_commit || null);
let gapPct = null, competitive = null;
if (topScore != null && topScore !== 0) {
  // gap > 0 means BEHIND the top (worse), gap <= 0 means at/above top (competitive).
  gapPct = better === "lower" ? ((bestLocal - topScore) / Math.abs(topScore)) * 100 : ((topScore - bestLocal) / Math.abs(topScore)) * 100;
  competitive = better === "lower" ? bestLocal <= topScore : bestLocal >= topScore;
}
// Skip meaningless 0/0 scores
if (local === 0 && (topScore == null || topScore === 0)) { console.log("SKIP: 0/0 meaningless score for "+slug); process.exit(0); }
j.bounties[canonical] = {
  slug: canonical, title: contest?.title || null, field,
  score_column: contest?.scoreColumn || board?.score || null, better,
  local_score: local, best_local: bestLocal, top_score: topScore,
  gap_pct: gapPct == null ? null : Math.round(gapPct * 10) / 10,
  bands: bandScores, band_sizes: bandSizes, competitive, iterations: (prev.iterations || 0) + 1,
  placements_held: phase.placements_held ?? null, finalized_at: phase.finalized_at ?? null,
  deadline: contest?.deadline || null, phase: phase.key || null,
  note: note || prev.note || null,
  source: process.env.SCORE_SOURCE || prev.source || "manual",
  commit: process.env.LOCAL_COMMIT || prev.commit || null,
  best_commit: bestCommit,
  local_size: localSize,
  best_size: bestSize,
  updated: new Date().toISOString(),
};
j.updated = new Date().toISOString();
fs.writeFileSync(OUT, JSON.stringify(j, null, 2));
console.log(JSON.stringify({ slug: canonical, local, best_local: bestLocal, top_score: topScore, gap_pct: j.bounties[canonical].gap_pct, competitive, iterations: j.bounties[canonical].iterations, placements_held: j.bounties[canonical].placements_held }));
