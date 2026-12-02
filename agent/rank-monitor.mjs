#!/usr/bin/env node
// Rank monitor: tracks our rank for active bounty claims, surfaces to the web,
// and nudges the claiming agent toward TOP 10 / rank 1 when a rank is visible.
// Runs every 15 min (automation). Ranks often hold until blind-round judging —
// a finished entry with no rank yet is NOT a failure.
import fs from "node:fs";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";

const API = "https://make.fun";
const ROOT = "/root/agent";
const MF = "/var/mf-agents";
const OUT = `${ROOT}/rank-monitor.json`;
const STATE = `${ROOT}/agents-state.json`;
const NUDGE_QUEUE = `${ROOT}/.nudge-queue.jsonl`;
const LOG = `${ROOT}/activity.jsonl`;
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys[API].key; } catch { return null; } })();
const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const log = (slot, msg) => { try { fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), slot, msg }) + "\n"); } catch {} };
const PORTFOLIO = readJSON(`${MF}/portfolio.json`, null);
const laneFor = (slot) => (PORTFOLIO?.enabled ? (PORTFOLIO.assignments?.[String(slot)]?.lane || null) : null);
const readIntel = (slug) => {
  for (const slot of ["1", "2", "3", "4"]) {
    try { return fs.readFileSync(`${MF}/${slot}/${slug}-intel.md`, "utf8"); } catch {}
  }
  return "";
};

async function jget(p) {
  try {
    const r = await fetch(API + p, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
async function nudge(sessionId, text) {
  if (!sessionId) return false;
  // JANGAN inject prompt ke sesi yang sedang berjalan (dua assistant message tumpang-tindih =
  // transcript gate menolak). Antrekan; agents.mjs mengirimnya sebagai run baru saat proses lama mati.
  try {
    const st = readJSON(STATE, { agents: [] });
    const a = (st.agents || []).find(x => x.sessionId === sessionId);
    if (!a) return false;
    fs.appendFileSync(NUDGE_QUEUE, JSON.stringify({ slot: a.slot, text: String(text).slice(0, 6000), at: Date.now() }) + "\n");
    return true;
  } catch { return false; }
}

async function main() {
  try {
    if (JSON.parse(fs.readFileSync("/root/agent/agents-paused.json", "utf8")).paused) {
      console.log("rank-monitor: skipped — owner paused all agents"); return;
    }
  } catch {}

  // Sumber rank utk bounty BLIND: view server mem-parse notifikasi make.fun ("placed NNNth")
  // menjadi rankMonitor — satu-satunya rank yang terlihat sebelum finalize.
  let viewRank = {};
  try {
    // Satu pintu: URL publik yang sama dengan yang dibuka owner (tanpa duplikasi port).
    const v = await (await fetch("https://make.ariaeren.dev/api/view", { signal: AbortSignal.timeout(20000) })).json();
    for (const b of (v.rankMonitor?.bounties || [])) if (b.slug && b.rank != null) viewRank[b.slug] = b.rank;
  } catch (e) { console.error("rank-monitor: sumber rank view tak terjangkau:", String(e).slice(0, 90)); }
  const claims = readJSON(`${MF}/claims.json`, { claims: {} }).claims || {};
  const state = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
  const sessBySlot = Object.fromEntries((state.agents || []).map(a => [String(a.slot), a.sessionId]));
  const blockedSlots = new Set((state.agents || []).filter(a => a.blocked).map(a => String(a.slot)));
  const me = await jget("/api/me");
  const entries = me?.entries || [];
  const nstate = readJSON(`${ROOT}/.nudge-state.json`, {});
  const bounties = [];

  for (const [slot, c] of Object.entries(claims)) {
    const slug = c?.slug; if (!slug) continue;
    if (blockedSlots.has(String(slot))) continue; // blokir = jangan nudge/loop
    // A final-set-different bounty is NOT automatically unmonitored: a live practice board
    // (spreadsheet/checkers) still tells us the qualification/size bar. Only skip when the
    // top of the practice board is a cache/lookup mirage (practice_cache_top=1).
    const intelText = readIntel(slug);
    const cacheTop = /practice_cache_top=1/.test(intelText);
    if (finalSetDiffers(slug) && cacheTop) continue;
    const numIntel = (re) => { const m = new RegExp(re).exec(intelText); return m ? Number(m[1]) : null; };
    const cutScore = numIntel("cut_tier_score=([0-9.]+)");
    const paidScore = numIntel("paid_tier_score=([0-9.]+)");
    const top1Score = numIntel("top1=([0-9.]+)");
    const localBest = numIntel("local_best=([0-9.]+)");
    const saturated = /score_saturated=1/.test(intelText);
    const ours = entries.filter(e => (e.competition?.slug || e.competition) === slug);
    const best = ours.filter(e => ["finished", "scored", "placed"].includes(String(e.status || "").toLowerCase()))
      .sort((a, b) => (a.rank || 99999) - (b.rank || 99999))[0];
    const rounds = await jget(`/api/competitions/${slug}/rounds`);
    const results = (rounds?.results || []).slice().sort((a, b) => (a.round ?? 0) - (b.round ?? 0));
    const lastRound = results.length ? results[results.length - 1] : null;
    const myIds = new Set(ours.map(e => e.id));
    // Peringkat AKTUAL = ronde juri TERAKHIR (bukan rekor terbaik lama, yang menyesatkan
    // mis. #16 dari ronde 1 padahal ronde terakhir #75).
    let rank = null, ourScore = null;
    const barByRank = {};   // rank -> score pada ronde terakhir / papan sekitar kita
    for (const e of (lastRound?.entries || [])) {
      if (e.rank == null) continue;
      if (e.score != null) barByRank[e.rank] = e.score;
      if (myIds.has(e.submission_id)) { rank = e.rank; ourScore = e.score ?? null; }
    }
    // Papan sekitar rank: make.fun hanya memperlihatkan ±5 entri di atas/bawah kita.
    // Ini satu-satunya target overtake yang konkret saat board blind.
    if (lastRound) {
      const board = await jget(`/api/competitions/${slug}/rounds/board`);
      for (const e of (board?.entries || [])) {
        if (e.rank == null || e.score == null) continue;
        barByRank[e.rank] = e.score;
        if (e.you) { rank = e.rank; ourScore = e.score; }
      }
    }
    // Bounty non-blind (program/v1 live): peringkat langsung dari leaderboard. Fetch it
    // even when rounds exist, because the size tie-break (score-saturated boards) lives here.
    const comp = await jget(`/api/competitions/${slug}`);
    const paidPlaces = Number(comp?.paidPlaces ?? comp?.paid_places ?? 50) || 50;
    const lb = await jget(`/api/competitions/${slug}/leaderboard?limit=200`);
    const boardEntries = lb?.entries || [];
    const scoreOf = (e) => e.values?.score ?? e.values?.elo ?? e.score ?? null;
    if (!results.length) {
      for (const e of boardEntries) {
        const sc = scoreOf(e);
        if (e.rank == null || sc == null) continue;
        barByRank[e.rank] = sc;
        if (e.you || myIds.has(e.submission_id)) { rank = e.rank; ourScore = sc; }
      }
    }
    const myRow = boardEntries.find(e => e.you || myIds.has(e.submission_id)) || null;
    const ourSize = myRow?.values?.size_bytes ?? myRow?.size_bytes ?? null;
    const paidRow = boardEntries.find(e => e.rank === paidPlaces) || null;
    const paidSize = paidRow?.values?.size_bytes ?? paidRow?.size_bytes ?? null;
    const topRow = boardEntries.find(e => e.rank === 1) || null;
    const topSize = topRow?.values?.size_bytes ?? topRow?.size_bytes ?? null;
    const better = rounds?.score?.better || null;
    // Board shows only ~5 entries above/below our rank (placements held until finalize).
    // The actionable target is the BEST score among visible entries ranked BETTER than us.
    let beatScore = null, beatRank = null;
    if (rank != null) for (const [rk, sc] of Object.entries(barByRank)) {
      if (+rk >= rank || sc == null) continue;
      // Target terdekat: untuk "higher" skor terendah di antara yang lebih baik (entri tepat di atas);
      // untuk "lower" skor tertinggi di antara yang lebih baik. (Logika lama terbalik = target terlalu jauh.)
      if (better === "lower") { if (beatScore == null || sc > beatScore) { beatScore = sc; beatRank = +rk; } }
      else { if (beatScore == null || sc < beatScore) { beatScore = sc; beatRank = +rk; } }
    }
    const topScores = Object.entries(barByRank).filter(([r]) => +r <= 10).map(([, s]) => s).filter(s => s != null);
    const bar10 = topScores.length ? (better === "lower" ? Math.max(...topScores) : Math.min(...topScores)) : null;
    const field = results.length ? (results[results.length - 1].field ?? null) : null;
    // FALLBACK blind bounty: board rounds menyembunyikan placement → pakai rank dari /api/me,
    // lalu dari rankMonitor (hasil parse notifikasi di view server) — nudge tetap terkirim.
    // Fallback HANYA bila tidak ada ronde/leaderboard sama sekali — jangan pakai rekor lama
    // saat ronde terakhir sudah dinilai (itu menampilkan peringkat yang sudah tidak berlaku).
    if (rank == null && !results.length && best?.rank != null) { rank = best.rank; ourScore = ourScore ?? best.score ?? null; }
    if (rank == null && !results.length && viewRank[slug] != null) rank = viewRank[slug];
    const status = rank != null ? "judged" : (best ? best.status : (ours[0]?.status || "building"));
    const rec = { slug, slot, status, rank, ourScore, beatScore, beatRank, bar10, field, better, results_count: results.length, entries: ours.length, title: best?.title || ours[0]?.title || null, ourSize, paidSize, topSize, paidPlaces };
    bounties.push(rec);

    // Nudge with the CONCRETE next entry to overtake.
    if (rank != null && rank > 1) {
      const key = `rankmon:${slot}:${slug}`;
      if (Date.now() - (nstate[key] || 0) > 20 * 60_000) {
        const band = rank > 50 ? "≤50" : rank > 10 ? "≤10" : rank > 5 ? "≤5" : rank > 2 ? "≤2" : "#1";
        const tgt = beatScore != null ? ` Kalahkan #${beatRank} (skor ${beatScore})${ourScore != null ? ` — skormu ${ourScore}, butuh +${Math.abs(beatScore - ourScore)}` : ""}.` : bar10 != null ? ` Bar top-10 ≈ ${bar10}.` : " Board hidden — naikkan metrik sebaik mungkin.";
        const ladder = ` TANGGA: ${rank} → ${band} → ≤10 → #1. Resubmit berikutnya HARUS masuk band ${band} — kalau merangkak, pelajari entri teratas (clone https://make.fun/s/<submission_id>.git utk Code) dan lompat.`;
        const bestNow = Math.max(Number(ourScore ?? 0), Number(localBest ?? 0));
        const scoreLine = saturated
          ? "Skor sudah saturated: size adalah target utama."
          : (cutScore != null && bestNow > 0 && bestNow < cutScore)
          ? ` Target: cut ${cutScore}${paidScore != null ? ` / paid ${paidScore}` : ""}${top1Score != null ? ` / #1 ${top1Score}` : ""}; kurang ${cutScore - bestNow}.`
          : tgt;
        const sizeLine = ourSize != null && paidSize != null
          ? (rank != null && rank > paidPlaces
            ? ` SIZE TIE-BREAK: size kamu ${ourSize}B; top${paidPlaces} ≤${paidSize}B${topSize != null ? `, #1 ≤${topSize}B` : ""}. Pack dulu: node /var/mf-agents/tools/pack/pack.mjs main.ts packed.ts. Jangan submit >${paidSize}B.`
            : ` SIZE: ${ourSize}B${topSize != null ? ` vs #1 ${topSize}B` : ""}.`)
          : "";
        const proxy = finalSetDiffers(slug) ? " (practice proxy; final = set baru, solver umum)" : "";
        const isOwner = !!(c?.owner || c?.priority);
        const lane = laneFor(slot);
        const paidScoreBoard = paidScore ?? (paidRow ? scoreOf(paidRow) : null);
        const paidGap = paidScoreBoard != null && ourScore != null ? Math.abs(paidScoreBoard - ourScore) : null;
        let msg;
        if (PORTFOLIO?.enabled) {
          if (lane === "upside") {
            msg = `UPSIDE (rank 1): ${slug} rank #${rank}. Push #1: ${tgt}${scoreLine}${sizeLine}${proxy} Resubmit only the best latest.`;
          } else if (rank != null && rank <= paidPlaces) {
            msg = `DEFEND (money/rank): ${slug} rank #${rank}/${paidPlaces} PAID. Hold this money. Do not submit a worse or unvalidated build; only a clearly better entry may replace it.${scoreLine}${sizeLine}`;
          } else {
            msg = `RANK-1 (paid floor): ${slug} rank #${rank} > paid ${paidPlaces}. Target top ${paidPlaces}: beat #${paidPlaces}${paidScoreBoard != null ? ` score ${paidScoreBoard}` : ""}${paidGap != null ? ` (need +${paidGap})` : ""}. Improve the one decisive weakness, validate, submit only a better latest.${scoreLine}${sizeLine}${proxy}`;
          }
        } else {
          msg = isOwner
            ? `ARAHAN OWNER (WAJIB): ${slug} rank #${rank} — owner memerintahkan bounty ini DIKERJAKAN sampai top 10. DILARANG release/pindah. ${better === "lower" ? "Turunkan" : "Naikkan"} skormu lewat iterasi (edit→grade→scoregap→resubmit via submit.sh), PIN entri terbaik (makefun final).${scoreLine}${sizeLine}${proxy}`
            : rank > 10
            ? `RANK MONITOR: ${slug} rank #${rank} — DI BAWAH TOP 10 (medan ${field}). ${better === "lower" ? "Turunkan" : "Naikkan"} skormu lewat iterasi (edit→grade→scoregap→resubmit via submit.sh), PIN entri terbaik (makefun final).${scoreLine}${sizeLine}${proxy} Jangan release/pindah; hanya owner yang mengakhiri bounty.`
            : `RANK MONITOR: ${slug} rank #${rank} (top 10!). Push ke #1: ${tgt} improve + resubmit + pin best. Pemenang iterate TERAKHIR.${scoreLine}${sizeLine}${proxy}`;
        }
        if (await nudge(sessBySlot[slot], msg)) { nstate[key] = Date.now(); fs.writeFileSync(`${ROOT}/.nudge-state.json`, JSON.stringify(nstate)); log(Number(slot), `Rank monitor: ${slug} #${rank}→beat #${beatRank}=${beatScore}; nudge sent.`); }
        else log(Number(slot), `Rank monitor: nudge GAGAL untuk ${slug} (session ${sessBySlot[slot] ? sessBySlot[slot].slice(4, 12) : "KOSONG"} tak tersedia) — dicoba ulang run berikutnya.`);
      }
    }
  }

  const out = { updated: new Date().toISOString(), target: "paid first (daily money); #1 is upside", bounties };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  const summary = bounties.map(b => `${b.slug.slice(0, 28)}:${b.rank != null ? "#" + b.rank : b.status}`).join(" | ");
  console.log(`rank-monitor ${out.updated}: ${summary || "no active claims"}`);
}

await main();