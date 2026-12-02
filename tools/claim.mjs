#!/usr/bin/env node
// Atomic bounty claim coordination. Usage:
//   node claim.mjs list
//   node claim.mjs claim <slot> <slug> [owner]
//   node claim.mjs release <slot>
// Refuses a slug already held by another slot. Lock + temp-rename = no race.
import fs from "node:fs";
import path from "node:path";
import { classifyQuota } from "/var/mf-agents/tools/quota-policy.mjs";
import { readStatus } from "/var/mf-agents/tools/status-lib.mjs";

const FILE = "/var/mf-agents/claims.json";
const LOCK = "/var/mf-agents/.claims.lock";
const OPP = "/var/mf-agents/opportunities.json";
const BANNED = "/var/mf-agents/banned-slugs.json";
const PRIORITY = "/var/mf-agents/priority-slugs.json";
const POLICY = "/var/mf-agents/policy.json";
const MIN_REWARD = (() => { try { return Number(JSON.parse(fs.readFileSync(POLICY, "utf8")).min_reward_usd ?? 100); } catch { return 100; } })();
// FOCUS: a deliberate top-1 push may hold ONE slug on more than one slot, each slot
// building its own independent entry (separate repo/commit). Outside focus, duplicate
// slug claims stay refused so slots never duplicate work by accident.
const FOCUS = (() => { try { return JSON.parse(fs.readFileSync("/var/mf-agents/focus.json", "utf8")); } catch { return null; } })();
const focusAllows = (slug, slot) => {
  if (!FOCUS?.enabled) return false;
  const a = FOCUS.slugs?.[slug];
  return Array.isArray(a) && a.map(String).includes(String(slot));
};
const PORTFOLIO = (() => { try { return JSON.parse(fs.readFileSync("/var/mf-agents/portfolio.json", "utf8")); } catch { return null; } })();
const portfolioAllows = (slug, slot) => !!(PORTFOLIO?.enabled && String(PORTFOLIO.assignments?.[String(slot)]?.slug || "") === String(slug));
// Role enforcement: slot 1 rank-1 (Code/Games/Trading), slot 2 daily Growth, slot 3 daily (Code/Games/Trading/Growth fallback), slot 4 image (Growth).
// Slot 2: lane Growth/Writing kini hanya bounty X-act (dilarang) atau hadiah $2 — jadi
// fallback otonom ke Games/Code kecil agar slot tidak menganggur. Slot 4 tetap lane gambar.
const ROLE_CATS = { "1": ["Code", "Games", "Trading"], "2": ["Growth", "Writing", "Games", "Code", "Trading"], "3": ["Code", "Games", "Trading", "Growth", "Writing"], "4": ["Growth", "Writing", "Games", "Code", "Trading"] };
const MF_KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
async function hasSubmitted(slug) {
  if (!MF_KEY || !slug) return false;
  try {
    const r = await fetch("https://make.fun/api/me", { headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return false;
    const d = await r.json();
    return (d.entries || []).some(e => { const c = e.competition; return (c?.slug || c) === slug; });
  } catch { return false; }
}
function ownerApproved(slug) {
  // Satu sumber izin operator: priority-slugs.json (bukan file approval terpisah).
  try {
    const o = JSON.parse(fs.readFileSync(PRIORITY, "utf8") || "[]");
    const list = Array.isArray(o) ? o : (o.slugs || []);
    return list.some(x => (typeof x === "string" ? x : x?.slug) === slug);
  } catch { return false; }
}
const operator = () => process.env.MF_OWNER_OVERRIDE === "1";
function categoryOf(slug) {
  try {
    const d = JSON.parse(fs.readFileSync(OPP, "utf8"));
    const all = [...(d.opportunities || []), ...(d.enterable_now || []), ...(d.daily_suggestions || []), ...(d.code_suggestions || []), ...(d.rank1_suggestions || [])];
    const hit = all.find(o => o.slug === slug);
    return hit?.category || null;
  } catch { return null; }
}

function acquire() {
  for (let i = 0; i < 50; i++) {
    try { fs.mkdirSync(LOCK); return true; }
    catch {
      // Break stale lock left by a killed process (older than 30s).
      try { if (Date.now() - fs.statSync(LOCK).mtimeMs > 30_000) { fs.rmdirSync(LOCK); continue; } } catch {}
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
    }
  }
  throw new Error("could not acquire claims lock");
}
function release() { try { fs.rmdirSync(LOCK); } catch {} }
function read() { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { updated: null, claims: {} }; } }
function write(j) {
  j.updated = new Date().toISOString();
  const tmp = FILE + ".tmp." + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(j, null, 2));
  fs.renameSync(tmp, FILE);
}

const [cmd, a, b] = process.argv.slice(2);
acquire();
try {
  const j = read();
  j.claims = j.claims || {};
  if (cmd === "list") {
    console.log(JSON.stringify(j, null, 2));
  } else if (cmd === "claim") {
    const slot = String(a), slug = String(b);
    if (!slot || !slug) throw new Error("usage: claim <slot> <slug>");
    if (!["1","2","3","4"].includes(slot)) { console.error(`REFUSED: slot "${slot}" tidak valid — pakai 1/2/3/4 (kesalahan format membuat klaim tak terlihat launcher).`); process.exit(2); }
    const prev = j.claims[slot];
    // PRIORITAS OWNER: slug yang ditandai owner tidak boleh ditukar otomatis oleh agent.
    if (prev?.owner && prev.slug !== slug) { console.error(`REFUSED: slot ${slot} sedang memegang bounty PRIORITAS OWNER ${prev.slug}. DILARANG pindah.`); release(); process.exit(2); }
    const holder = Object.entries(j.claims).find(([s, c]) => c?.slug === slug && s !== slot);
    if (holder && !focusAllows(slug, slot)) { console.error(`REFUSED: ${slug} already claimed by slot ${holder[0]}`); release(); process.exit(2); }
    if (holder) console.log(`FOCUS: ${slug} shared with slot ${holder[0]} — independent entry for slot ${slot}.`);
    // STATUS make.fun: jangan mulai kerja yang butuh API saat status hold/unknown.
    const st = await readStatus({ need: ["api"], freshMs: 60_000 });
    if (st.state === "hold") {
      console.error(`REFUSED: status make.fun ${st.description} (${st.problems.map(p => p.id + ":" + p.status).join(",")}) — klaim ditunda sampai proceed.`);
      release(); process.exit(2);
    }
    if (st.state === "slow") console.log(`NOTE: status make.fun slow — klaim dilanjutkan, beri waktu lebih untuk API.`);
    // External-act bounties (X post/repost, play-link POST.json) cannot be satisfied by this harness alone.
    if (/post[-_]x[-_]|post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|boost[-_]x|bounty-entrants-daily|bounty-contributed-daily|make[-_]?minecraft|gta6-01|recording/i.test(slug)) {
      console.error(`REFUSED: ${slug} is an external-act bounty (needs X post / POST.json play link). Skip it.`);
      release(); process.exit(2);
    }
    // AUTONOMOUS GATE (API-driven, bukan tebakan keyword):
    // 1) slug HARUS ada di make.fun — ghost claim (mis. news-image-20261130 404) bikin agent bakar token.
    // 2) deliverable JANGAN boleh mengandung recording_* — lane recording = human/Freebuff, di luar agent.
    let claimOpensAt = 0, claimFeeUsd = 0, apiVerified = false, bodyReward = 0;
    if (MF_KEY) {
      try {
        const hdr = { Accept: "application/json", "x-api-key": MF_KEY };
        const cr = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}`, { headers: hdr, signal: AbortSignal.timeout(15000) });
        if (cr.status === 404) { console.error(`REFUSED: ${slug} TIDAK ADA di make.fun (ghost claim — edisi belum/batal). Pilih dari hunter/portfolio yang live.`); release(); process.exit(2); }
        if (cr.ok) {
          apiVerified = true;
          const body = (await cr.json().catch(() => null)) || {};
          // API mengembalikan objek kompetisi LANGSUNG (bukan dibungkus .competition).
          const cc = body.competition || body;
          bodyReward = Number(cc.rewardAmount ?? cc.reward_amount ?? 0) || 0;
          if (cc.status && cc.status !== "open") { console.error(`REFUSED: ${slug} status "${cc.status}" (belum open). Klaim nanti setelah bounty dibuka.`); release(); process.exit(2); }
          // AMPUH: sesi/transkrip SEBELUM opening ditolak make.fun (thinking_in_window).
          // Jadi bounty yang opensAt-nya masih di depan TIDAK boleh diklaim/dibangun sekarang.
          const opensAt = Date.parse(cc.opensAt || cc.opens_at || 0);
          claimOpensAt = opensAt || 0;
          claimFeeUsd = Number(cc.entryFeeUsd || cc.entry_fee_usd || 0) || 0;
          // Kuota total/harian: kalau sudah 0, klaim tidak berguna (tidak bisa submit).
          if (!opensAt || Date.now() >= opensAt) {
            const qr = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}/quota`, { headers: hdr, signal: AbortSignal.timeout(15000) });
            if (qr.ok) {
              const q = await qr.json().catch(() => null);
              const blindOpen = q?.blind_round_slot?.available === true;
              const qc = classifyQuota(q);
              if (q && !blindOpen && qc.state === "total") {
                console.error(`REFUSED: ${slug} kuota entri TOTAL/hard habis (total_left=${qc.totalLeft}, hard_left=${qc.hardLeft}). Tidak bisa submit lagi; jangan klaim.`);
                release(); process.exit(2);
              }
              if (q && !blindOpen && qc.state === "daily") {
                console.log(`NOTE: ${slug} kuota HARIAN habis (day_left=0, reset ${q?.day?.resets_at || "?"}); klaim disimpan, submit setelah reset.`);
              }
            }
          }
          // Prep pra-opening: hanya untuk mengikat klaim + menyiapkan kit. Sesi build TETAP
          // dibuat setelah opening (transkrip pra-opening ditolak make.fun).
          const prep = process.env.MF_PREOPEN_PREP === "1";
          if (opensAt && Date.now() < opensAt) {
            if (!prep) {
              console.error(`REFUSED: ${slug} baru dibuka ${new Date(opensAt).toISOString()} — sesi/transkrip sebelum opening ditolak make.fun. Tunggu opening, lalu sesi BARU.`);
              release(); process.exit(2);
            }
            console.log(`PREP: ${slug} diklaim untuk persiapan; build/sesi baru setelah ${new Date(opensAt).toISOString()}.`);
          }
        }
        if (cr.ok) {
          const rr = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}/requirements`, { headers: hdr, signal: AbortSignal.timeout(15000) });
          if (rr.ok) {
            const req = await rr.json().catch(() => null);
            const rec = (req?.deliverables || []).find(d => /recording/i.test(String(d.name || "")) || /recording/i.test(String(d.kind || "")));
            if (rec) { console.error(`REFUSED: ${slug} butuh deliverable "${rec.name}" (recording) — lane manusia/Freebuff. Agent hanya bounty otonom (code/image/text + repo/commit).`); release(); process.exit(2); }
          }
        }
      } catch {} // network error -> fail closed below
    }
    // FAIL CLOSED: tanpa verifikasi API, slug bisa ghost/berbayar/recording. Jangan klaim.
    if (!apiVerified) {
      console.error(`REFUSED: ${slug} tidak bisa diverifikasi ke make.fun (API gagal). Jangan klaim buta.`);
      release(); process.exit(2);
    }
    // Static patterns: site bounties (butuh screenshot/transcript nyata) — lane ini otonom.
    // news-image TIDAK dibanned: deliverable-nya gambar yang digenerate kode (lane agent 4).
    if (/(^|[-])site[-]|black[-_]?friday[-_]?deal[-_]?finder/i.test(slug)) {
      console.error(`REFUSED: ${slug} adalah bounty site (butuh transcript/screenshot) — pilih bounty otonom lain.`);
      release(); process.exit(2);
    }
    // Banned/skip list (repeated failures or unsuitable harness).
    try {
      const banned = JSON.parse(fs.readFileSync(BANNED, "utf8") || "{}");
      // Prioritas operator (slug di priority-slugs + env) boleh melewati skip-list.
      const priorityBypass = (process.env.MF_PRIORITY_CLAIM === "1" || process.env.MF_OWNER_OVERRIDE === "1") && (ownerApproved(slug) || portfolioAllows(slug, slot));
      if (banned[slug] && !priorityBypass) { console.error(`REFUSED: ${slug} is on the skip list (${banned[slug].reason}). Pilih bounty lain.`); release(); process.exit(2); }
    } catch {}
    // GERBANG KELAYANGAN (tujuan owner: rank 1, minimal top 10, hadiah nyata):
    // medan >=1000 = top-10 praktis mustahil; hadiah <10 tempat = top-10 tidak dibayar.
    // Bypass HANYA untuk klaim prioritas owner (arg "owner" / env MF_OWNER_OVERRIDE).
    let meta = null;
    try {
      const opp = JSON.parse(fs.readFileSync(OPP, "utf8"));
      meta = (opp.opportunities || []).find(o => o.slug === slug) || null;
    } catch {}
    const field = Number(meta?.effective_field ?? meta?.field ?? 0);
    const paidPlaces = Number(meta?.paid_places ?? 0);
    // Owner override = tindakan OPERATOR, bukan jalan pintas agen. Arg "owner" saja TIDAK
    // cukup (dulu dipakai agen slot 4 untuk memaksa news-image medan 15k). Wajib env
    // MF_OWNER_OVERRIDE=1 DAN slug terdaftar di priority-slugs.json.
    const ownerRequest = operator() && (ownerApproved(slug) || portfolioAllows(slug, slot)) && process.argv.includes("owner");
    // Prioritas operator (slug di priority-slugs.json) boleh melewati gerbang medan TANPA
    // mengunci klaim sebagai owner — supaya tetap auto-release saat event ENDED.
    const priorityRequest = process.env.MF_PRIORITY_CLAIM === "1" && (ownerApproved(slug) || portfolioAllows(slug, slot));
    if (process.argv.includes("owner") && !ownerRequest) {
      console.error(`NOTE: arg "owner" diabaikan — butuh env MF_OWNER_OVERRIDE=1 + slug terdaftar di ${PRIORITY}.`);
    }
    const ownerOverride = ownerRequest || priorityRequest || (prev?.owner && prev.slug === slug);
    if (!ownerOverride && field >= 1000) {
      const reason = `medan ${field} — top 10 tidak realistis`;
      console.error(`REFUSED: ${slug} ${reason}. Pilih bounty kecil (field < 1000); bounty besar hanya lewat priority-slugs operator.`);
      release(); process.exit(2);
    }
    if (!ownerOverride && paidPlaces > 0 && paidPlaces < 10) {
      const reason = `hanya ${paidPlaces} tempat berhadiah — top 10 tidak dibayar`;
      console.error(`REFUSED: ${slug} ${reason}. Pilih bounty dengan >=10 tempat berhadiah.`);
      release(); process.exit(2);
    }
    // LANE BERBAYAR: only the explicit micro lane (portfolio assignment lane=micro,
    // fee <= $0.50) or an operator env may take it. Normal lanes still refuse.
    const microAllowed = portfolioAllows(slug, slot) && String(PORTFOLIO?.assignments?.[String(slot)]?.lane || "") === "micro" && claimFeeUsd <= 0.5;
    if (claimFeeUsd > 0 && !microAllowed && process.env.MF_ALLOW_FEE !== "1") {
      console.error(`REFUSED: ${slug} biaya masuk $${claimFeeUsd} — lane berbayar tidak diikuti (kecuali lane micro).`);
      release(); process.exit(2);
    }
    // REWARD FLOOR: bounty < $100 tidak layak mengejar top10/rank1.
    const rewardUsd = Number((meta?.pot_usd && Number(meta.pot_usd) > 0 ? meta.pot_usd : bodyReward) || 0);
    if (rewardUsd > 0 && rewardUsd < MIN_REWARD) {
      console.error(`REFUSED: ${slug} reward $${rewardUsd} < $${MIN_REWARD} — di bawah floor; jangan klaim.`);
      release(); process.exit(2);
    }
    const allowed = ROLE_CATS[slot];
    const cat = categoryOf(slug);
    if (allowed && cat && !allowed.includes(cat)) {
      console.error(`REFUSED: slot ${slot} role allows ${allowed.join("/")}, but ${slug} is ${cat}. Pick a bounty matching your role.`);
      release(); process.exit(2);
    }
    // Anti-waste (rank-1 slot): submit current before switching (don't abandon half-built work).
    // Agent CAN release freely if it judges the bounty unwinnable — autonomy preserved.
    const existing = j.claims[slot]?.slug;
    if (slot === "1" && existing && existing !== slug) {
      const done = await hasSubmitted(existing);
      if (!done) {
        console.error(`NOTE: slot 1 belum submit ${existing}. Submit dulu atau release jika tidak winnable, lalu claim ${slug}.`);
        // Soft guidance, not a hard block — agent autonomy preserved.
      }
    }
    if (process.env.MF_DRY_RUN === "1") {
      console.log(`DRY_RUN: slot ${slot} ${slug} lolos semua gate; tidak menulis claim.`);
      release(); process.exit(0);
    }
    j.claims[slot] = {
      slug, slot, category: cat, timestamp: new Date().toISOString(),
      ...(claimOpensAt ? { opensAt: new Date(claimOpensAt).toISOString() } : {}),
      ...(priorityRequest || (prev?.priority && prev.slug === slug) ? { priority: true } : {}),
      ...(ownerRequest || (prev?.owner && prev.slug === slug) ? { owner: true } : {}),
    };
    write(j);
    console.log(`OK: slot ${slot} claimed ${slug}`);
    console.log(`CATATAN: launcher memulai SESI BARU untuk bounty ini. JANGAN menulis kode di sesi ini — akhiri giliran sekarang.`);
  } else if (cmd === "release") {
    const cur = j.claims[String(a)];
    // Klaim prioritas OWNER tidak boleh dilepas agen (dulu agen slot 1 melepas fighting-game
    // di tengah final round). Hanya operator: env MF_OWNER_OVERRIDE=1 + slug di priority-slugs.json.
    const portfolioRelease = operator() && process.env.MF_PORTFOLIO_RELEASE === "1";
    if ((cur?.owner || cur?.priority) && !(operator() && ownerApproved(cur.slug)) && !portfolioRelease) {
      console.error(`REFUSED: slot ${a} memegang bounty PRIORITAS OWNER ${cur.slug}. Agen tidak boleh melepas. Hubungi operator.`);
      release(); process.exit(2);
    }
    delete j.claims[String(a)];
    write(j);
    console.log(`OK: released slot ${a}`);
  } else {
    console.error("usage: claim.mjs list|claim <slot> <slug>|release <slot>");
    release(); process.exit(1);
  }
} finally { release(); }
