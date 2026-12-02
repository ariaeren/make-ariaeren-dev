#!/usr/bin/env node
// Gerbang tangga submit: jangan kirim perbaikan kecil. Floor = paidPlaces asli
// dari intel (mis. 10 untuk 10 place, 50 untuk 50 place), bukan 50 hardcoded. Kualifikasi
// practice memakai cut_tier_score (mis. 46th); paid_tier_score = target uang.
import fs from "node:fs";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";
import { saturatedSizeGate } from "/var/mf-agents/tools/submit-rules.mjs";
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
const readText = (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return ""; } };
async function contestInfo(slug) {
  try {
    const r = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}`, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const b = await r.json(); return b.competition || b;
  } catch { return null; }
}
async function scoreInfo(slug) {
  try {
    const r = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}/rounds`, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const b = await r.json(); return b.score || null;
  } catch { return null; }
}
async function jget(p) {
  try {
    const r = await fetch("https://make.fun" + p, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(10000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
async function myEntries(slug) {
  const me = await jget("/api/me");
  return (me?.entries || []).filter(e => (e.competition?.slug || e.competition) === slug);
}
async function entryMetric(id) {
  const d = await jget(`/api/submissions/${encodeURIComponent(id)}`);
  if (!d) return null;
  const sc = d.scores?.[0];
  const score = Number(sc?.performance?.scores?.score ?? sc?.agent?.mean ?? sc?.agent?.scores ?? NaN);
  const size = Number(d.snapshot?.bytes ?? NaN);
  return { score: Number.isFinite(score) ? score : null, size: Number.isFinite(size) ? size : null, commit: d.commit_sha || null };
}

const slug = process.argv[2];
const localSizeArg = Number(process.argv[3]) || null;
const head = process.argv[4] || null;
if (!slug) process.exit(0);
if (process.env.BAND_GATE_FORCE === "1") { console.log("BAND_GATE: FORCE (operator)"); process.exit(0); }
const sg = read(process.env.SCOREGAP_PATH || "/var/mf-agents/scoregap.json", { bounties: {} });
const rec = sg.bounties?.[slug] || Object.values(sg.bounties || {}).find(x => x?.slug === slug);
const ci = await contestInfo(slug);
// FAIL CLOSED: tanpa metadata kontes, kategori/harness tak diketahui — jangan pernah
// menyimpulkan "text-only" lalu melewati gate.
if (!ci) {
  console.log(`SUBMIT_BLOCKED_API: ${slug} metadata kontes tidak terbaca. Tidak boleh submit tanpa verifikasi.`);
  process.exit(1);
}
const cat = String(ci?.category || "").toLowerCase();
const harness = String(ci?.harness || ci?.harnessKind || "").toLowerCase();
const si = await scoreInfo(slug);
// Growth/Writing murni TIDAK punya metrik lokal. Bounty ber-metrik "Judge win rate"
// juga tidak punya grade deterministik (grade-local mustahil) — gate skor dilewati,
// tapi submit tetap lewat validate.sh + overfit + anti-spin.
const textOnly = ["growth", "writing"].includes(cat);
const judgeOnly = /judge|win.?rate/i.test(String(si?.title || ci?.scoreColumn?.title || ci?.score_column?.title || ""));
const gradeRequired = !textOnly && !judgeOnly && (/(program|agent)\/v1/.test(harness) || ["code", "games", "trading"].includes(cat));
if (!rec) {
  if (gradeRequired) {
    console.log(`SUBMIT_BLOCKED_NO_SCOREGAP: ${slug} (${cat || "?"}/${harness || "?"}) wajib grade asli dulu. Jalankan: bash /var/mf-agents/tools/grade.sh <kit> <repo>.`);
    process.exit(1);
  }
  console.log(`BAND_GATE: ${slug} text/judge tanpa metrik lokal deterministik — gate skor dilewati; validate+overfit tetap wajib.`);
  process.exit(0);
}
const bands = rec.bands || {};
if (rec.source !== "grade-local") {
  console.log(`SUBMIT_BLOCKED_FAKE_SCOREGAP: ${slug} scoregap bukan hasil grade-local (source=${rec.source || "manual"}). Jalankan grade.sh; data manual/fake tidak boleh dipakai.`);
  process.exit(1);
}
if (rec.commit && head && rec.commit !== head && rec.best_commit !== head) {
  console.log(`SUBMIT_BLOCKED_STALE_GRADE: commit ${head.slice(0,8)} berbeda dari commit yang di-grade ${String(rec.commit).slice(0,8)}. Jalankan grade.sh untuk commit terbaru.`);
  process.exit(1);
}
// NEVER DOWNGRADE THE CURRENT FINAL PIN: a submit that is worse than the pinned entry
// (lower score, or equal score with larger size) is a wasted quota. The current pin is
// fetched live; if it is the same commit, the anti-spin/duplicate gate handles it.
try {
  const fe = await jget(`/api/competitions/${encodeURIComponent(slug)}/final-entry`);
  const pinId = fe?.final_pick?.submission_id;
  const pin = pinId ? await entryMetric(pinId) : null;
  const candIsBest = !!(head && rec.best_commit && String(head) === String(rec.best_commit));
  const candScore = candIsBest ? Number(rec.best_local) : Number(rec.local_score ?? rec.best_local);
  const candSize = candIsBest ? Number(rec.best_size ?? rec.local_size) : Number(rec.local_size ?? rec.best_size);
  const sameAsPin = !!(pin?.commit && head && String(pin.commit) === String(head));
  if (pin && !sameAsPin && candScore != null && pin.score != null) {
    const worseScore = candScore < pin.score - 1e-9;
    const sameScoreLarger = Math.abs(candScore - pin.score) < 1e-9 && pin.size != null && candSize != null && candSize >= pin.size;
    if (worseScore || sameScoreLarger) {
      console.log(`SUBMIT_BLOCKED_WORSE_THAN_PIN: ${slug} kandidat skor ${candScore.toLocaleString("en-US")} size ${candSize} vs pin ${pin.score.toLocaleString("en-US")} size ${pin.size}. Submit ini hanya membuang kuota; pertahankan pin atau buat entry yang lebih baik (skor, lalu size).`);
      process.exit(1);
    }
  }
} catch {}

// FINAL ENTRY = MOST RECENT for some bounties (nonogram: "your most recent submission
// before the deadline is your final entry"). A later worse submission silently replaces a
// better one, so never let the latest entry become worse: compare against the account's
// most recent entry for this slug (score first, then size).
try {
  const me = await jget("/api/me");
  const mine = (me?.entries || [])
    .filter(e => (e.competition?.slug || e.competition) === slug)
    .sort((a, b) => new Date(b.created_at || b.createdAt || 0) - new Date(a.created_at || a.createdAt || 0));
  const latest = mine[0];
  if (latest && head && String(latest.commit_sha || "") !== String(head)) {
    const lm = await entryMetric(latest.id);
    const candIsBest = !!(head && rec.best_commit && String(head) === String(rec.best_commit));
    const candScore = candIsBest ? Number(rec.best_local) : Number(rec.local_score ?? rec.best_local);
    const candSize = Number(rec.local_size ?? rec.best_size ?? localSizeArg ?? 0);
    if (lm?.score != null && Number.isFinite(candScore)) {
      const worse = candScore < lm.score - 1e-9 ||
        (Math.abs(candScore - lm.score) < 1e-9 && lm.size != null && candSize > 0 && candSize >= lm.size);
      if (worse) {
        console.log(`SUBMIT_BLOCKED_LATEST_DOWNGRADE: ${slug} kandidat skor ${candScore.toLocaleString("en-US")} size ${candSize} vs entri terakhir ${lm.score.toLocaleString("en-US")} size ${lm.size}. Final entry = submission TERAKHIR; jangan turunkan. Buat yang lebih baik dulu.`);
        process.exit(1);
      }
    }
  }
} catch {}

// Practice/final-different: top dev = cache practice; target sebenarnya = generalisasi.
const finalDiff = finalSetDiffers(slug);
if (finalDiff) {
  const baselines = read("/var/mf-agents/baselines.json", {});
  const baseline = Number(baselines[slug] || 0);
  const localF = rec.local_score ?? rec.best_local;
  if (localF == null || Number(localF) <= 0) {
    console.log(`SUBMIT_BLOCKED_NO_SCORE: ${slug} skor lokal tidak valid (${localF}). Grade ulang solver umum yang benar.`);
    process.exit(1);
  }
  // Final set berbeda BUKAN alasan membuang kuota di bawah kualifikasi.
  // Kalau criteria menyebut top-N practice yang lolos final, pakai target paid-tier intel.
  const critText = readText(`/var/mf-agents/criteria/${slug}.md`) + "\n" + readText(`/var/mf-agents/criteria/${slug}.json`);
  const qualify = /highest on the practice board|entrants? highest on the practice|top\s+\d+[^.]{0,80}practice/i.test(critText);
  if (qualify) {
    let intel = "";
    for (const slot of ["1", "2", "3", "4"]) {
      const f = `/var/mf-agents/${slot}/${slug}-intel.md`;
      if (fs.existsSync(f)) { intel = fs.readFileSync(f, "utf8"); break; }
    }
    // Kualifikasi = practice CUT (46th), bukan paid place. Paid place = uang, lebih tinggi.
    const cutScore = Number((/cut_tier_score=([0-9.]+)/.exec(intel) || [])[1]);
    const paidScore = Number((/paid_tier_score=([0-9.]+)/.exec(intel) || [])[1]);
    const qualScore = Number.isFinite(cutScore) && cutScore > 0 ? cutScore : paidScore;
    if (qualScore && Number(localF) < qualScore) {
      console.log(`SUBMIT_BLOCKED_QUALIFY: ${slug} lokal ${Number(localF).toLocaleString("en-US")} < target kualifikasi cut ${qualScore.toLocaleString("en-US")}. Jangan submit; perbaiki dulu (kuota submit terbatas).`);
      process.exit(1);
    }
    if (paidScore && Number(localF) < paidScore) console.log(`QUALIFY_OK_PAID_PENDING: ${slug} lolos cut (${qualScore}) tetapi belum tier berbayar ${paidScore}; submit untuk kualifikasi, lanjut improve.`);
  }
  // SIZE TIE-BREAK: pakai ukuran RESMI dari grade-local (rec.local_size), bukan jumlah
  // byte git (grade mengecualikan starter yang tidak diubah). Size yang lebih besar dari
  // size terkecil pada skor terbaik kalah tie-break → kecilkan dulu.
  // The best graded commit owns best_size; the latest grade may be a larger docs-only commit.
  const isBestCommit = !!(rec.best_commit && head === rec.best_commit);
  const gradedSize = isBestCommit ? Number(rec.best_size ?? rec.local_size ?? process.argv[3] ?? 0)
    : (rec.local_size != null ? Number(rec.local_size) : Number(process.argv[3] || 0));
  if (rec.best_size != null && gradedSize && gradedSize > Number(rec.best_size)) {
    console.log(`SUBMIT_BLOCKED_SIZE: ${slug} size ter-grade ${gradedSize} > ${rec.best_size} (size terbaik pada skor ini). Kecilkan dulu — size adalah tie-break.`);
    process.exit(1);
  }
  if (baseline && localF != null && Number(localF) <= baseline) {
    console.log(`SUBMIT_BLOCKED_BASELINE: ${slug} skor lokal ${Number(localF).toLocaleString("en-US")} ≤ house baseline ${baseline.toLocaleString("en-US")}.`);
    process.exit(1);
  }
  // FINAL-SET-DIFFERENT REGRESSION: the candidate must not be worse than our best graded
  // entry. The old branch skipped this, so a later 786,044 replaced a 798,899 on a final-set-different bounty.
  // If the candidate IS the best commit, its score is best_local and it is allowed.
  const candIsBestCommit = !!(head && rec.best_commit && String(head) === String(rec.best_commit));
  const candScore = candIsBestCommit ? Number(rec.best_local) : Number(localF);
  if (!candIsBestCommit && rec.best_local != null && Number.isFinite(candScore) && candScore < Number(rec.best_local) - 1e-9) {
    console.log(`SUBMIT_BLOCKED_REGRESSION_FINAL: ${slug} kandidat ${candScore.toLocaleString("en-US")} < rekor ${Number(rec.best_local).toLocaleString("en-US")} (best_commit ${String(rec.best_commit || "?").slice(0, 8)}). Jangan submit yang lebih buruk; checkout/submit best_commit itu, atau buat yang lebih baik.`);
    process.exit(1);
  }
  // ROOT-CAUSE FIX: a final-set-different bounty can still be SCORE-SATURATED.
  // When many entries share the top score (spreadsheet 1,000,000), rank is decided by
  // SIZE. The old branch exited here and never checked the paid size cutoff, so 7.4 KB
  // entries were submitted while the paid cutoff was 6.9 KB. Gate the cutoff (and require
  // a strict size improvement over our own best) before any submit.
  const candSize = Number(rec.local_size ?? rec.best_size ?? localSizeArg ?? 0);
  const mine = await myEntries(slug);
  const paidPlaces = Number(ci.paidPlaces ?? ci.paid_places ?? 50) || 50;
  // LIVE paid cutoff: band_sizes in scoregap is a grade-time snapshot; the board moves fast
  // (spreadsheet paid cutoff went 6,983 -> 5,897 within an hour). Gate on the live size.
  const lb = await jget(`/api/competitions/${encodeURIComponent(slug)}/leaderboard`);
  const paidRow = (lb?.entries || []).find(e => e.rank === paidPlaces) || null;
  const livePaidSize = paidRow?.values?.size_bytes ?? paidRow?.size_bytes ?? null;
  const myRow = (lb?.entries || []).find(e => e.you || mine.some(x => x.id === e.submission_id)) || null;
  const currentSize = myRow?.values?.size_bytes ?? myRow?.size_bytes ?? null;
  const sgate = saturatedSizeGate({
    score: localF, bands: rec.bands, bandSizes: rec.band_sizes, paidPlaces,
    candidateSize: candSize, bestSize: currentSize, hasEntry: mine.length > 0 || !!myRow,
    paidCutoffSize: livePaidSize,
  });
  if (!sgate.ok) {
    console.log(`SUBMIT_BLOCKED_SIZE_CUTOFF: ${slug} ${sgate.reason}. Jangan submit entry yang tidak masuk paid size; pack/minify dulu (node /var/mf-agents/tools/pack/pack.mjs main.ts packed.ts) lalu ukur ulang.`);
    process.exit(1);
  }
  if (sgate.code === "SIZE_OK") console.log(`SIZE_GATE: ${slug} ${sgate.reason}.`);
  console.log(`GENERALIZATION_OK: ${slug} final set BERBEDA dari practice; band dev diabaikan. lokal ${Number(localF ?? 0).toLocaleString("en-US")}${baseline ? ` > baseline ${baseline.toLocaleString("en-US")}` : ""}; submit solver umum valid, jangan hardcode practice.`);
  process.exit(0);
}
// Skor yang disubmit HARUS skor commit saat ini, bukan rekor best lama dari commit lain.
const curScore = rec.local_score ?? rec.best_local ?? rec.local_score;
if (rec.best_local != null && curScore != null && Number(curScore) < Number(rec.best_local) - 1e-9) {
  console.log(`SUBMIT_BLOCKED_REGRESSION: ${slug} commit ini skor ${Number(curScore).toLocaleString("en-US")} < rekor ${Number(rec.best_local).toLocaleString("en-US")}. Jangan submit yang lebih buruk; buat yang lebih baik dulu.`);
  process.exit(1);
}
if (!Object.keys(bands).length) {
  // Tanpa bands (board hidden), pakai target paid-tier dari intel lawan. Jangan bakar
  // kuota submit untuk entry yang belum mencapai tier berbayar.
  let intel = "";
  try {
    for (const slot of ["1", "2", "3", "4"]) {
      const f = `/var/mf-agents/${slot}/${slug}-intel.md`;
      if (fs.existsSync(f)) { intel = fs.readFileSync(f, "utf8"); break; }
    }
  } catch {}
  const cutScore = Number((/cut_tier_score=([0-9.]+)/.exec(intel) || [])[1]);
  const tierScore = Number((/paid_tier_score=([0-9.]+)/.exec(intel) || [])[1]);
  const tierRank = Number((/paid_tier_rank=(\d+)/.exec(intel) || [])[1]);
  const localScore = rec.best_local ?? rec.local_score;
  const gateScore = Number.isFinite(cutScore) && cutScore > 0 ? cutScore : tierScore;
  if (gateScore && localScore != null && Number(localScore) < gateScore) {
    console.log(`SUBMIT_BLOCKED_TIER: ${slug} lokal ${Number(localScore).toLocaleString("en-US")} < target kualifikasi ${gateScore.toLocaleString("en-US")}. Jangan submit; improve dulu (kuota submit terbatas).`);
    process.exit(1);
  }
  console.log(`BAND_GATE: ${slug} tidak punya band skor (judge/continuous) — gate dilewati.`);
  process.exit(0);
}
const rm = read("/root/agent/rank-monitor.json", { bounties: [] });
const row = (rm.bounties || []).find(b => b.slug === slug);
const rank = row?.rank ?? null;
const target = rank == null || rank > 50 ? 50 : rank > 10 ? 10 : rank > 5 ? 5 : rank > 2 ? 2 : 1;
const band = bands[target];
const local = rec.local_score ?? rec.best_local;
const localSize = rec.local_size != null ? Number(rec.local_size) : localSizeArg;
const better = rec.better === "lower" ? "lower" : "higher";
if (band == null || local == null) { console.log(`BAND_GATE: data band lokal tidak lengkap untuk ${slug} — gate dilewati.`); process.exit(0); }
const ok = better === "lower" ? Number(local) <= Number(band) : Number(local) >= Number(band);
const fmt = v => Number(v).toLocaleString("en-US");
const advisory = process.env.BAND_ADVISORY === "1";
if (!ok) {
  console.log(`${advisory ? "BAND_TARGET" : "SUBMIT_BLOCKED_LADDER"}: ${slug} rank ${rank ?? "?"} → target berikut TOP ${target}, butuh skor ${better === "lower" ? "≤" : "≥"} ${fmt(band)}, skor lokal ${fmt(local)}. ${advisory ? "JANGAN submit; naikkan band dulu." : "Perbaikan kecil tidak boleh disubmit. Bangun lompatan band dulu (100→50→20→5→#1)."}`);
  process.exit(advisory ? 0 : 1);
}
// Skor sama dengan band → tie-break ukuran: entry harus <= ukuran di rank target.
const bandSize = rec.band_sizes?.[target];
if (Number(local) === Number(band) && bandSize != null && localSize != null && localSize > Number(bandSize)) {
  console.log(`${advisory ? "BAND_TARGET_SIZE" : "SUBMIT_BLOCKED_TIEBREAK"}: skor sudah menyamai TOP ${target}, tetapi ukuran entry ${fmt(localSize)} B > ${fmt(bandSize)} B (ukuran di rank target). Perkecil/minify dulu; tie-break = size lebih kecil.`);
  process.exit(advisory ? 0 : 1);
}
console.log(`BAND_GATE: OK — rank ${rank ?? "?"}, target top${target}; lokal ${fmt(local)} vs band ${fmt(band)}${bandSize != null ? `, size ${fmt(localSize ?? 0)} vs ${fmt(bandSize)}` : ""}.`);
process.exit(0);
