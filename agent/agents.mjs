#!/usr/bin/env node
// 3 autonomous make.fun agents for @ariaeren.
// - Fresh recorded session per launch (previous slot session archived → /open stays 4, no contamination).
// - Cost-aware models: defaults = verified-eligible ids; overrides ONLY via /model page (view.mjs).
// - Shared atomic claims + pre-submit validator + rejection feedback tools.
// - Quota backoff, no duplicate bounty across slots.
import fs from "node:fs";
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { classify } from "./model-policy.mjs";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";
import { classifyQuota } from "/var/mf-agents/tools/quota-policy.mjs";
import { readStatus } from "/var/mf-agents/tools/status-lib.mjs";
const execFileAsync = promisify(execFile);

const STATE = "/root/agent/agents-state.json";
const LOG = "/root/agent/activity.jsonl";
const CLAIMS = "/var/mf-agents/claims.json";
const PRIORITY_FILE = "/var/mf-agents/priority-slugs.json";
const DIRECTIVES = "/root/agent/directives.json";
const POLICY_FILE = "/var/mf-agents/policy.json";
const MIN_REWARD = (() => { try { return Number(JSON.parse(fs.readFileSync(POLICY_FILE, "utf8")).min_reward_usd ?? 100); } catch { return 100; } })();
const FOCUS_FILE = "/var/mf-agents/focus.json";
const FOCUS = (() => { try { return JSON.parse(fs.readFileSync(FOCUS_FILE, "utf8")); } catch { return null; } })();
const PORTFOLIO_FILE = "/var/mf-agents/portfolio.json";
const readPortfolio = () => readJSON(PORTFOLIO_FILE, null);
const focusSlugFor = (slot) => {
  if (!FOCUS?.enabled) return null;
  for (const [slug, slots] of Object.entries(FOCUS.slugs || {})) if ((slots || []).map(String).includes(String(slot))) return slug;
  return null;
};
const isFocusSlug = (slug) => !!(FOCUS?.enabled && slug && Object.keys(FOCUS.slugs || {}).includes(slug));
const focusActive = () => !!(FOCUS?.enabled && (!FOCUS.until || Date.parse(FOCUS.until) > Date.now()));
let CYCLE_DIRECTIVES = {};
const TOOLS = "/var/mf-agents/tools";
const DB = "/root/.local/share/opencode/opencode.db";
const MODEL_CONFIG = "/root/agent/model-config.json";
const OPENCODE = "/root/.opencode/bin/opencode";
const NUDGE_QUEUE = "/root/agent/.nudge-queue.jsonl";
// Setiap giliran agen (launch baru ATAU nudge) wajib berpikir dulu: rencana 5 baris di
// PLAN.md (folder slot, bukan repo bounty), 3 kandidat lever, pilihan gain/jam, timebox.
// Ini yang membuat "tercepat" terukur, bukan churn.
const THINK_FIRST = `

THINK FIRST (wajib sebelum edit):
1) Tulis/segarkan PLAN.md di folder kerja ini (BUKAN di repo bounty) dengan 5 baris: skor sekarang vs target #1; 3 kandidat lever + estimasi gain & jam; pilihan (gain/jam tertinggi yang terbukti di intel/lessons); timebox <=90 menit; cara ukur (grade lokal).
2) Bandingkan dengan teknik top; buang tweak kosmetik. finalSetDiffers -> buang cache/lookup practice (0 di final).
3) Baru edit/commit/grade. Perbarui PLAN.md saat lever berubah.
4) Kalau skor sudah saturated (banyak entri skor sama): SIZE adalah tie-break — jalankan /var/mf-agents/tools/pack/pack.mjs, lalu size-rank.mjs; jangan submit di atas live paid cutoff.
5) WEAK SELF-CHECK: jalankan /var/mf-agents/tools/weak-check.mjs <slug>. Kalau WEAK=YES, JANGAN submit; perbaiki skor/size dulu.
6) PLATFORM SKILL: baca https://make.fun/skill.md?ga=1652353030.1794835020.1796200140 sekali; akun @ariaeren sudah terhubung lewat API key — jangan cetak credential. Orkestrator yang klaim; kamu build/grade/submit; claimer yang klaim USDC. Hambatan keras: cari solusi sendiri dulu.`;
const SESSION_MAP = "/root/agent/session-bounties.json";
const MF_KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
// Repo kerja bisa bernama <slug>, <slug>-repo, <slug>-kit. Pakai direktori yang ADA,
// supaya nudge "tulis file" tidak menunjuk path yang tidak pernah dibuat.
// Sinyal kemajuan NYATA: ada file kerja yang berubah sejak `sinceMs` — tak peduli
// agen menulis lewat write/edit atau shell heredoc. Mencegah nudge palsu "belum build".
function workTouched(slot, sinceMs) {
  const base = `/var/mf-agents/${slot}`;
  let hit = false;
  const walk = (d, depth) => {
    if (hit || depth > 3) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (hit) return;
      if (e.name === "node_modules" || e.name === ".git") continue;
      const p = `${d}/${e.name}`;
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (!/\.(ts|tsx|js|mjs|cjs|py|html|css|json|md|png|jpe?g|webp|svg|sh|txt)$/i.test(e.name)) continue;
      try { if (fs.statSync(p).mtimeMs >= sinceMs) { hit = true; return; } } catch {}
    }
  };
  walk(base, 0);
  return hit;
}

function latestWorkMtime(slot, slug) {
  const base = bountyDir(slot, slug);
  let max = 0;
  const walk = (d, depth) => {
    if (depth > 3) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name === ".git" || e.name === "node_modules" || e.name === "out") continue;
      const p = `${d}/${e.name}`;
      try {
        if (e.isDirectory()) walk(p, depth + 1);
        else max = Math.max(max, fs.statSync(p).mtimeMs);
      } catch {}
    }
  };
  walk(base, 0);
  return max;
}

function bountyDir(slot, slug) {
  const base = `/var/mf-agents/${slot}`;
  const exact = `${base}/${slug}`;
  if (fs.existsSync(exact)) return exact;
  try {
    const hit = fs.readdirSync(base).find(n => n === slug || n.startsWith(slug + "-"));
    if (hit) return `${base}/${hit}`;
  } catch {}
  return exact;
}

// Entry file WAJIB dibaca dari kriteria/kit — bukan tebakan dari nama slug.
// (Bug lama: tiny-checkers (agent/v1, main.py) dinudge "WRITE main.ts".)
function requiredEntry(slot, slug) {
  const texts = [];
  try { texts.push(fs.readFileSync(`/var/mf-agents/criteria/${slug}.md`, "utf8")); } catch {}
  const repo = bountyDir(slot, slug);
  for (const p of [`${repo}-kit/RULES.txt`, `${repo}-kit/competition.yaml`, `${repo}/RULES.txt`]) {
    try { texts.push(fs.readFileSync(p, "utf8")); } catch {}
  }
  const all = texts.join("\n");
  // Kriteria menyebut entry WAJIB secara eksplisit — itu sumber paling kuat.
  if (/\bmain\.py\b\s*\(WAJIB\)/i.test(all)) return "main.py";
  if (/\bmain\.ts\b\s*\(WAJIB\)/i.test(all)) return "main.ts";
  // Harness/protocol resmi: agent/v1 = main.py; program/v1 = main.ts.
  try {
    const kit = JSON.parse(fs.readFileSync(`${repo}-kit/kit.json`, "utf8"));
    const proto = String(kit.protocol || kit.harness || kit.harness_id || "");
    if (/agent\/v1|agent-fun\/agent/i.test(proto)) return "main.py";
    if (/program\/v1|program-fun\/program/i.test(proto)) return "main.ts";
  } catch {}
  if (/agent\/v1/i.test(all) && !/program\/v1/i.test(all)) return "main.py";
  if (/\bmain\.py\b/i.test(all) && !/\bmain\.ts\b/i.test(all)) return "main.py";
  if (/\bmain\.ts\b/i.test(all) && !/\bmain\.py\b/i.test(all)) return "main.ts";
  if (/python|image/i.test(slug)) return "main.py";
  return "main.ts";
}

// Jadwal resmi per bounty (di-cache 5 menit). Dipakai untuk gerbang opening:
// make.fun menolak transkrip sesi yang dimulai SEBELUM opensAt (thinking_in_window).
const OPEN_CACHE = new Map();
async function competitionMeta(slug) {
  if (!slug || !MF_KEY) return { opensAt: 0 };
  const c = OPEN_CACHE.get(slug);
  if (c && Date.now() - c.at < 5 * 60_000) return c;
  try {
    const r = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}`, {
      headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000),
    });
    if (r.status === 404) { const v = { at: Date.now(), missing: true, opensAt: 0 }; OPEN_CACHE.set(slug, v); return v; }
    if (!r.ok) return { opensAt: 0 };
    const body = (await r.json()) || {};
    const cc = body.competition || body;
    const v = { at: Date.now(), opensAt: Date.parse(cc.opensAt || cc.opens_at || 0) || 0, status: cc.status, deadline: cc.deadline, reward: Number(cc.rewardAmount ?? cc.reward_amount ?? 0) || 0, missing: false };
    OPEN_CACHE.set(slug, v); return v;
  } catch { return { opensAt: 0 }; }
}
async function hasSubmitted(slug) {
  if (!MF_KEY) return false;
  try {
    const r = await fetch("https://make.fun/api/me", { headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return false;
    const d = await r.json();
    return (d.entries || []).some(e => { const c = e.competition; const s = c?.slug || c; return s === slug; });
  } catch { return false; }
}
async function entryDone(slug, sinceMs = 0) {
  if (!MF_KEY || !slug) return false;
  try {
    const r = await fetch("https://make.fun/api/me", { headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return false;
    const d = await r.json();
    // Only count entries created AFTER the current claim (avoid stale historical "finished" → premature release churn).
    return (d.entries || []).some(e => {
      const c = e.competition;
      const created = Date.parse(e.created_at || 0);
      return (c?.slug || c) === slug && created >= sinceMs && ["scored", "finished", "passed", "placed"].includes(String(e.status || "").toLowerCase());
    });
  } catch { return false; }
}
// Build-ratio watchdog: if agent spends >70% tokens on shell/explore vs write/edit, nudge to BUILD.
async function buildRatioWatchdog(agents) {
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  const claimsBr = readJSON(CLAIMS, { claims: {} }).claims || {};
  for (const a of agents) {
    if (!a.running || !a.sessionId) continue;
    if (!claimsBr[String(a.slot)]?.slug) continue; // tanpa klaim = fase berburu, eksplorasi sah
    const key = "build:" + a.slot;
    if (activeDirective(CYCLE_DIRECTIVES, a.slot)) continue;
    if (Date.now() - (nstate[key] || 0) < 20 * 60_000) continue;
    // Sudah punya entri ter-grade = fase optimasi (banyak benchmark/shell itu SAH).
    const sgBr = readJSON("/var/mf-agents/scoregap.json", { bounties: {} }).bounties || {};
    if (sgBr[claimsBr[String(a.slot)]?.slug]?.commit) continue;
    try {
      const lines = fs.readFileSync(`/root/agent/slots/slot-${a.slot}.log`, "utf8").split("\n").slice(-150);
      let shell = 0, build = 0;
      for (const l of lines) {
        if (l.includes('"tool":"shell"') || l.includes('"tool":"read"') || l.includes('"tool":"glob"')) shell++;
        if (l.includes('"tool":"write"') || l.includes('"tool":"edit"')) build++;
      }
      const total = shell + build;
      if (total > 20 && build / total < 0.2) {
        const msg = `WATCHDOG EFISIENSI: ${Math.round(build/total*100)}% tool calls kamu write/edit, sisanya explore. STOP ls/read/curl. WRITE CODE SEKARANG. Buat entry-mu. Setiap menit explore = token terbuang = tidak menang. BUILD > READ.`;
        const ok = await nudgeSession(a.sessionId, msg);
        if (ok) { nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate)); log(a.slot, `Build-ratio: ${Math.round(build/total*100)}% → nudge WRITE.`); }
      }
    } catch {}
  }
}

// Overfit watchdog: SATU SUMBER logika dengan overfit-gate.mjs (tidak duplikasi pola).
async function overfitWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const slug = claims[String(a.slot)]?.slug;
    if (!slug || !finalSetDiffers(slug) || !a.sessionId) continue;
    const dir = bountyDir(a.slot, slug);
    let out = "", bad = false;
    try { await execFileAsync("node", [`${TOOLS}/overfit-gate.mjs`, dir, slug], { timeout: 30000 }); }
    catch (e) { bad = true; out = String(e.stderr || e.message || "").trim(); }
    if (!bad) continue;
    const key = "overfit:" + a.slot + ":" + slug;
    if (Date.now() - (nstate[key] || 0) < 30 * 60_000) continue;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    await nudgeSession(a.sessionId, `${out || "OVERFIT TERDETEKSI"}\nHAPUS hardcode/cache practice SEKARANG. Final set dibuat baru dan berbeda; hardcode practice = gagal final. Bangun solver UMUM untuk input unseen; kecilkan size lewat optimasi algoritma.`);
    log(a.slot, `Overfit watchdog: ${slug} → nudge hapus hardcode practice.`);
  }
}

// Banned/skip watchdog: klaim pada skip-list dilepas OLEH ORCHESTRATOR (bukan agent).
async function bannedWatchdog(agents) {
  const banned = readJSON("/var/mf-agents/banned-slugs.json", {});
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const c = claims[String(a.slot)];
    const slug = c?.slug;
    if (!slug) continue;
    if (c?.priority || c?.owner) continue; // prioritas operator menang atas skip-list
    if (!banned[slug]) continue;
    const key = "banned:" + a.slot + ":" + slug;
    if (Date.now() - (nstate[key] || 0) < 10 * 60_000) continue;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    try {
      await execFileAsync("node", [`${TOOLS}/claim.mjs`, "release", String(a.slot)], { timeout: 30000 });
      if (a.pid && pidAlive(a.pid)) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
      a.running = false; a.pid = null; a.sessionId = null;
      log(a.slot, `Watchdog banned: ${slug} (${banned[slug].reason}) → klaim dilepas oleh ORCHESTRATOR; slot bebas.`);
    } catch (e) { log(a.slot, `Watchdog banned: gagal melepas ${slug} — ${String(e?.message || e).slice(0, 80)}`); }
  }
}

// Model-denial watchdog: slot log menunjukkan 403/denied → JANGAN sentuh model-config.json
// (satu sumber: model HANYA bisa diganti lewat halaman /model). Cukup tandai state
// ---- AUTO MODEL FALLBACK (full autonomy) ----
// Kalau provider/model kena 429, timeout, saldo habis, atau 403, jangan tunggu owner.
// Pilih model recommended lain (bedifferent provider) dan lanjut di sesi yang sama.
function pickFallbackModel(slot, current, denied) {
  const pol = readJSON("/root/agent/model-policy.json", {});
  const cat = readJSON("/root/agent/model-catalog.json", { models: [] });
  const avail = new Set((cat.models || []).map(m => m.id));
  const curProv = String(current || "").split("/")[0];
  let list = (pol.recommended?.[String(slot)] || []).filter(id => avail.has(id) && id !== current && id !== denied);
  list = list.filter(id => classify(id, slot, pol, cat).verdict !== "blocked");
  list.sort((a, b) => (a.split("/")[0] === curProv ? 1 : 0) - (b.split("/")[0] === curProv ? 1 : 0));
  return list[0] || null;
}
function applyModelFallback(a, reason) {
  const now = Date.now();
  const fb = pickFallbackModel(a.slot, a.model, a.deniedModel);
  if (!fb) return false;
  const cfg = readJSON(MODEL_CONFIG, { slots: {} });
  a.fallbackBase = cfg.slots?.[String(a.slot)]?.model || a.model;
  a.fallbackModel = fb;
  a.fallbackUntil = now + 30 * 60_000;
  a.fallbackReason = reason;
  a.model = fb;
  a.provider = fb.split("/")[0];
  a.quotaBackoffUntil = null;
  a.running = false;
  if (a.pid) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
  a.pid = null;
  log(a.slot, `AUTO-FALLBACK model → ${fb} (${reason}); sesi/klaim/repo TETAP, lanjut otomatis.`);
  return true;
}
// Pantau error provider nyata dari log sesi yang sedang jalan.
async function providerHealthWatchdog(agents) {
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (!a.running || !a.sessionId) continue;
    const key = "fallback:" + a.slot;
    if (Date.now() - (nstate[key] || 0) < 10 * 60_000) continue;
    let reason = null;
    try {
      const lines = fs.readFileSync(`/root/agent/slots/slot-${a.slot}.log`, "utf8").split("\n").slice(-100);
      for (const l of lines) {
        if (!l.startsWith("{")) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        if (o.timestamp && Date.now() - o.timestamp > 15 * 60_000) continue;
        const e = o.error || {};
        const msg = String(e.message || o.part?.text || "");
        if (e.type === "provider.rate-limit" || /429|rate.?limit|too many requests/i.test(msg)) { reason = "rate-limit/429"; break; }
        if (e.type === "provider.transport" || /timed out waiting for response headers|fetch failed|ECONNRESET|ETIMEDOUT/i.test(msg)) { reason = "transport timeout"; break; }
        if (e.type === "provider.auth" && /insufficient balance|quota|credit/i.test(msg)) { reason = "saldo/kuota provider"; break; }
        if (e.status === 403 && /denied|not eligible/i.test(msg)) { reason = "403 model ditolak"; break; }
      }
    } catch {}
    if (!reason) continue;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    if (applyModelFallback(a, reason)) continue;
    a.quotaBackoffUntil = Date.now() + 30 * 60_000;
    a.running = false;
    if (a.pid) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
    a.pid = null;
    log(a.slot, `Provider bermasalah (${reason}) dan tidak ada model fallback — pause 30 menit.`);
  }
}

// (deniedModel) + pause slot; halaman /model otomatis menyembunyikan model yang ditolak
// sehingga owner memilih pengganti dari sana. Maksimal sekali per slot per 20 menit.
async function modelDenialWatchdog(agents) {
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const slot = a.slot;
    let denied = false, balance = false;
    try {
      const lines = fs.readFileSync(`/root/agent/slots/slot-${slot}.log`, "utf8").split("\n").slice(-60);
      for (const l of lines) {
        if (!l.startsWith("{")) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        if (o.timestamp && Date.now() - o.timestamp > 15 * 60_000) continue;
        const e = o.error || {};
        const msg = String(e.message || "");
        if (e.status === 403 && /denied|not eligible/i.test(msg)) { denied = true; break; }
        if (e.type === "provider.auth" && /insufficient balance/i.test(msg)) { balance = true; break; }
      }
    } catch {}
    if (!denied && !balance) continue;
    const key = "modeldenial:" + slot;
    if (Date.now() - (nstate[key] || 0) < 20 * 60_000) continue;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    if (denied) a.deniedModel = a.model || null;
    const reason = balance ? "saldo provider habis" : "403 model ditolak";
    if (applyModelFallback(a, reason)) continue;
    a.quotaBackoffUntil = Date.now() + 3 * 60 * 60_000;
    a.running = false;
    if (a.pid) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
    a.pid = null;
    log(slot, `${reason} (${a.model}) dan tidak ada model fallback — pause 3 jam.`);
  }
}

// Ghost-claim watchdog: klaim yang slug-nya 404 di make.fun (edisi batal/berganti nama) → auto-release.
// Akar masalah: slot 4 pernah berminggu-minggu "membangun" untuk news-image-20261130 yang tidak ada.
const ghostChecked = new Map();
async function ghostWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  for (const a of agents) {
    const slug = claims[String(a.slot)]?.slug;
    if (!slug) continue;
    if (Date.now() - (ghostChecked.get(slug) || 0) < 30 * 60_000) continue;
    ghostChecked.set(slug, Date.now());
    try {
      const r = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(slug)}`, { headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000) });
      if (r.status === 404) {
        spawn("node", [`${TOOLS}/claim.mjs`, "release", String(a.slot)], { stdio: "ignore", env: { ...process.env, MF_OWNER_OVERRIDE: "1" } });
        log(a.slot, `Ghost watchdog: ${slug} 404 di make.fun → klaim dilepas otomatis.`);
        if (a.running && a.sessionId) await nudgeSession(a.sessionId, `WATCHDOG GHOST-CLAIM: ${slug} TIDAK ADA di make.fun (404) — klaimmu dilepas otomatis. Ambil bounty dari saran hunter/portfolio yang live; klaim baru otomatis diverifikasi claim.mjs (ghost/recording ditolak).`);
      }
    } catch {}
  }
}

// After a bounty is scored/finished, nudge the agent to release the claim and move to the next bounty.
async function nextBountyWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const c = claims[String(a.slot)]; const slug = c?.slug;
    if (!slug) continue;
    const key = "next:" + a.slot + ":" + slug;
    if (Date.now() - (nstate[key] || 0) < 15 * 60_000) continue;
    if (c.owner) continue; // PRIORITAS OWNER: klaim bertanda owner TIDAK PERNAH dilepas otomatis
    // Bounty ENDED tidak boleh menyandera slot — bahkan kalau proses agen sudah berhenti
    // lebih awal. Lepas otomatis (non-owner); file/sesi tetap ada sampai purge ended-gate.
    if (await bountyEnded(slug)) {
      // Release OLEH ORCHESTRATOR. Priority/owner butuh override operator agar tidak nyangkut
      // selamanya setelah event selesai.
      try { spawn("node", [`${TOOLS}/claim.mjs`, "release", String(a.slot)], { stdio: "ignore", env: { ...process.env, MF_OWNER_OVERRIDE: "1" } }); } catch {}
      try { if (a.pid) process.kill(a.pid, "SIGKILL"); } catch {}
      a.running = false; a.pid = null;
      try {
        const pr = readJSON(PRIORITY_FILE, []);
        const next = (Array.isArray(pr) ? pr : []).filter(x => (typeof x === "string" ? x : x?.slug) !== slug);
        if (next.length !== (Array.isArray(pr) ? pr.length : 0)) fs.writeFileSync(PRIORITY_FILE, JSON.stringify(next, null, 2));
      } catch {}
      log(a.slot, `Bounty ${slug} ENDED → klaim dilepas otomatis (priority dibersihkan); slot bebas untuk target berikutnya.`);
      continue;
    }
    if (!a.running || !a.sessionId) continue;
    const since = Date.parse(c.timestamp || 0);
    if (!(await entryDone(slug, since))) continue;
    // AKAR "kita selalu disalip": entri finished BUKAN bounty selesai. Kalau bounty masih
    // terbuka (deadline belum lewat / status open), klaim DIPERTAHANKAN — justru saat itu
    // rival menyalip dan agen harus improve + resubmit (rank-monitor mengirim targetnya).
    if (!(await bountyEnded(slug))) {
      const k2 = "next-keep:" + a.slot + ":" + slug;
      if (Date.now() - (nstate[k2] || 0) > 60 * 60_000) {
        nstate[k2] = Date.now();
        fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
        log(a.slot, `Watchdog next-bounty: entri ${slug} selesai tapi bounty MASIH BERJALAN (deadline belum lewat) — klaim dipertahankan, improve & resubmit saat disalip.`);
      }
      continue;
    }
    const ok = await nudgeSession(a.sessionId, `WATCHDOG: Bounty ${slug} sudah BENAR-BENAR BERAKHIR (ended). Jalankan 'node ${TOOLS}/claim.mjs release ${a.slot}', lalu PILIH bounty berikutnya dari suggestions yang belum diklaim, klaim, dan mulai build→grade→validate→submit. Jangan idle. Terus siklus sampai target scored harian tercapai.`);
    if (ok) { nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate)); log(a.slot, `Watchdog next-bounty: ${slug} ENDED → nudge release & pilih berikutnya.`); }
  }
}

const SLOTS = [
  { slot: 1, model: "nvidia/nvidia/nemotron-3-ultra-550b-a55b", provider: "nvidia", role: "rank-1-code",
    focus: "RANK 1 ONLY. You are the BEST model (Nemotron Ultra 550B). Your ONLY goal is winning. Pick a SMALL-FIELD bounty (<500 entries) where rank 1 is achievable. Build something GENUINELY EXCELLENT — not merely complete. For Games: playable, visually impressive, fun, polished. For Code: your local score MUST BEAT the field top before you submit. DO NOT submit mediocre work. Iterate until your entry is the BEST in the field. Quality > speed. A rank-1 entry earns $1000; a rank-5000 entry earns $0.009. Think like a winner, not a participant. Never write HOPELESS.md or stop; only the owner ends a bounty. If the target is far, change the algorithm and keep going; the orchestrator preserves the claim." },
  { slot: 2, model: "alibaba-token-plan/qwen3.8-max", provider: "alibaba-token-plan", role: "daily-growth",
    focus: "Lane Growth via X (boost-x/post-x) is BANNED: those need a human to post on X (external act). Do NOT build scorekeepers for them. Work only autonomous bounties (repo/commit + code/text). Prefer a SMALL-FIELD games/code bounty (field <500) where top 10 is achievable, and write/build the BEST entry — not merely complete. Iterate on quality, then submit." },
  { slot: 3, model: "alibaba-token-plan/deepseek-v4-pro", provider: "alibaba-token-plan", role: "daily-code",
    focus: "RANK 1 in Code/Games. Pick SMALL-FIELD bounties (<500) where your code can BEAT the top. Build excellent, optimized solutions. Grade-local until your score EXCEEDS the field top. For Games: make it impressive and playable. DO NOT submit weak code. Never write HOPELESS.md or stop; only the owner ends a bounty. If a bounty is hard after real measured effort, change the algorithm and keep going; the orchestrator preserves the claim and the coordinator wakes you with a new strategy. Quality > volume. Every entry should aim for rank 1, not participation. For practice-vs-final-different bounties, the dev band is cache: target a general solver above the house baseline (GENERALIZATION_OK)." },
  { slot: 4, model: "alibaba-token-plan/deepseek-v4-pro", provider: "alibaba-token-plan", role: "image-artist",
    focus: "RANK 1 in IMAGE bounties (news-image, meme, poster). You CREATE images PROGRAMMATICALLY: write Python (Pillow/PIL, matplotlib, cairo) or Node (canvas, sharp, SVG→PNG) code that renders a stunning image. NOT AI image generation — CODE-BASED design. For news-image: research real news via web, then design a beautiful infographic (typography, layout, color, data viz). For meme: clever visual humor, clean design. For poster: striking composition. Make it VISUALLY EXCELLENT — magazine quality. Iterate on design until it looks professional. Rank 1 = the most informative, beautiful, well-designed image wins." },
];
const QUOTA_COOLDOWN_MS = 30 * 60_000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
function activeDirective(dirs, slot, at = Date.now()) {
  const d = dirs?.[String(slot)];
  if (!d) return null;
  if (d.until && Date.parse(d.until) < at) return null;
  return d;
}
const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const log = (slot, msg) => { fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), slot, msg }) + "\n"); console.log("slot" + slot, msg); };
function blockAgent(a, reason, extra = {}) {
  a.blocked = { at: new Date().toISOString(), reason: String(reason || "").slice(0, 300), ...extra };
  a.running = false;
  if (a.pid) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
  a.pid = null;
  log(a.slot, `BLOCKED (pekerjaan disimpan, tidak di-release): ${reason}`);
}

function ensureClaims() {
  fs.mkdirSync("/var/mf-agents", { recursive: true });
  if (!fs.existsSync(CLAIMS)) fs.writeFileSync(CLAIMS, JSON.stringify({ updated: new Date().toISOString(), claims: {} }, null, 2));
}

async function archiveSession(id) {
  if (!id) return;
  // Arsip langsung ke DB (metode deterministik): api PATCH ternyata tidak selalu menempel.
  // Retry 2x dengan busy_timeout agar aman dari lock saat server opencode menulis bersamaan.
  for (let i = 0; i < 2; i++) {
    try {
      await execFileAsync("python3", ["-c",
        `import sqlite3,sys,time
con=sqlite3.connect(sys.argv[1],timeout=5)
con.execute("PRAGMA busy_timeout=5000")
con.execute("UPDATE session_v2 SET time_archived=? WHERE id=? AND time_archived IS NULL",(int(time.time()*1000),sys.argv[2]))
con.commit()
import json
print(con.execute("SELECT time_archived IS NOT NULL FROM session_v2 WHERE id=?",(sys.argv[2],)).fetchone()[0])`,
        DB, id]);
      return;
    } catch (e) {
      if (i === 1) console.error("archive gagal 2x:", id, String(e.message || e).slice(0, 100));
      await new Promise(r => setTimeout(r, 300));
    }
  }
}

// Robust anti-duplicate: archive EVERY visible session of a slot dir except keepId.
// Independent of state staleness/rapid restarts → /open can never accumulate duplicates.
async function archiveSlotDir(dir, keepId) {
  let ids = [];
  try {
    const { stdout } = await execFileAsync("python3", ["-c",
      `import sqlite3,sys,json; con=sqlite3.connect(sys.argv[1]); print(json.dumps([r[0] for r in con.execute("SELECT id FROM session_v2 WHERE directory=? AND time_archived IS NULL", (sys.argv[2],))]))`,
      DB, dir], { timeout: 20000 });
    ids = JSON.parse(stdout);
  } catch { return; }
  for (const id of ids) if (id !== keepId) await archiveSession(id);
}
async function sessionExists(id) {
  if (!id) return false;
  try {
    const { stdout } = await execFileAsync("python3", ["-c",
      `import sqlite3,sys; con=sqlite3.connect(sys.argv[1]); print(1 if con.execute("SELECT 1 FROM session_v2 WHERE id=? LIMIT 1",(sys.argv[2],)).fetchone() else 0)`,
      DB, id], { timeout: 15000 });
    return stdout.trim() === "1";
  } catch { return false; }
}
async function latestSlotSession(dir) {
  try {
    const { stdout } = await execFileAsync("python3", ["-c",
      `import sqlite3,sys; con=sqlite3.connect(sys.argv[1]); r=con.execute("SELECT id FROM session_v2 WHERE directory=? AND time_archived IS NULL ORDER BY time_created DESC LIMIT 1",(sys.argv[2],)).fetchone(); print(r[0] if r else "")`,
      DB, dir], { timeout: 20000 });
    return stdout.trim() || null;
  } catch { return null; }
}

// ANTI-ARSIP permanen: sesi mati/duplikat DIHAPUS dari DB opencode — TAPI hanya milik bounty
// yang sudah ENDED. Sesi bounty yang masih berjalan disimpan (pending deletion) sampai ended.
// Sesi aktif (4 slot) tak tersentuh. Throttle 10 menit.
let purgeNextAt = 0;
async function purgeDeadSessions(agents) {
  // Aturan owner: sesi/file hanya dimusnahkan setelah bounty ENDED. Sesi duplikat bounty
  // yang masih berjalan diarsipkan (tidak tampil LIVE), bukan dihapus. Sesi tanpa peta
  // dipertahankan. Sesi milik bounty yang sudah dilepas (tidak diklaim) juga diarsipkan.
  try {
    const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
    const activeSlugs = new Set(Object.values(claims).map(c => c?.slug).filter(Boolean));
    const map = readJSON(SESSION_MAP, {});
    const { stdout } = await execFileAsync("python3", ["-c",
      `import sqlite3,sys,json
con=sqlite3.connect(sys.argv[1],timeout=5); con.execute("PRAGMA busy_timeout=5000")
print(json.dumps([{"id":r[0],"dir":r[1],"arch":r[2]} for r in con.execute("SELECT id,directory,time_archived FROM session_v2 WHERE directory LIKE '/var/mf-agents/%'")]))`,
      DB], { timeout: 30000 });
    const rows = JSON.parse(stdout || "[]");
    // Buang pemetaan sesi yang sudah tidak ada (mis. dihapus saat event ENDED).
    const liveIds = new Set(rows.map(r => r.id));
    const pruned = {};
    for (const [id, rec] of Object.entries(map)) if (liveIds.has(id)) pruned[id] = rec;
    if (Object.keys(pruned).length !== Object.keys(map).length) {
      fs.writeFileSync(SESSION_MAP, JSON.stringify(pruned, null, 2));
    }
    const doomed = [];
    for (const row of rows) {
      const rec = map[row.id];
      if (!rec?.slug) continue;                       // tak dikenal = JANGAN hapus
      const ended = await bountyEnded(rec.slug);
      if (ended) { doomed.push(row.id); continue; }    // ENDED = musnahkan
      // Masih berjalan tapi sudah tidak diklaim → arsipkan (sesi tetap ada sampai ENDED).
      if (!activeSlugs.has(rec.slug) && !row.arch) await archiveSession(row.id);
    }
    if (doomed.length) {
      await execFileAsync("python3", ["-c",
        `import sqlite3,sys,json
con=sqlite3.connect(sys.argv[1],timeout=5); con.execute("PRAGMA busy_timeout=5000")
ids=json.loads(sys.argv[2]); ph=",".join("?"*len(ids))
for t in ("session_message","session_part","session_inbox","instruction_state","todo","session_share"):
    try: con.execute("DELETE FROM %s WHERE session_id IN (%s)"%(t,ph),ids)
    except Exception: pass
con.execute("DELETE FROM session_v2 WHERE id IN (%s)"%ph,ids); con.commit()
print(len(ids))`, DB, JSON.stringify(doomed)], { timeout: 30000 });
      // Bersihkan referensi state ke sesi yang baru dimusnahkan (bounty ENDED), supaya
      // tidak ada sessionId hantu. save() setelah watchdog menulis state final.
      const dead = new Set(doomed);
      for (const a of agents) if (dead.has(a.sessionId)) { a.sessionId = null; a.running = false; a.pid = null; }
      console.log(`[purge] ${doomed.length} sesi bounty ENDED dihapus; sesi bounty berjalan dipertahankan.`);
    }
  } catch (e) { console.error("[purge] GAGAL:", String(e?.message || e).slice(0, 120)); }
}

// GATE PEMUSNAHAN FILE: HANYA bounty ENDED (status != open ATAU deadline lewat).
// Bounty yang masih berjalan tidak boleh filenya dihapus — kita harus bisa kembali
// memburu rank 1. Hasil "masih jalan" dicek ulang tiap 30 menit; 404 = ended.
const ENDED_CACHE = new Map();
async function bountyEnded(slug) {
  if (!slug || !MF_KEY) return false;
  const c = ENDED_CACHE.get(slug);
  if (c && (c.ended || Date.now() - c.at < 30 * 60_000)) return c.ended;
  try {
    const r = await fetch(`https://make.fun/api/competitions/${slug}`, { headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000) });
    if (r.status === 404) { ENDED_CACHE.set(slug, { ended: true, at: Date.now() }); return true; }
    if (!r.ok) { ENDED_CACHE.set(slug, { ended: false, at: Date.now() }); return false; }
    const body = (await r.json()) || {};
    // API mengembalikan objek kompetisi LANGSUNG; fallback ke .competition untuk kompatibilitas.
    const comp = body.competition || body;
    const dl = Date.parse(comp.deadline || 0);
    const ended = (comp.status && comp.status !== "open") || (dl && Date.now() > dl);
    ENDED_CACHE.set(slug, { ended, at: Date.now() });
    return ended;
  } catch { return false; }
}

function quotaExhausted(slot) {
  try {
    const lines = fs.readFileSync(`/root/agent/slots/slot-${slot}.log`, "utf8").trim().split("\n").slice(-30);
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      try {
        const o = JSON.parse(line);
        const text = o.part?.text || o.error?.message || "";
        if (/Quest balance|isn't enough left|complete a quest|insufficient.*credit|quota.*exceeded|rate.?limit|balance.*habis/i.test(text)) return true;
      } catch {}
    }
  } catch {}
  return false;
}

function save(agents) { fs.writeFileSync(STATE, JSON.stringify({ at: new Date().toISOString(), targetRank: 1, dailyIncome: true, agents }, null, 2)); }

function deskHint(slot, slug) {
  try {
    const d = JSON.parse(fs.readFileSync(`/var/mf-agents/${slot.slot}/${slug}-desk.json`, "utf8"));
    return `\nDESK/v1: campaign=${d.campaign} head=${d.head} open_unit=${d.open_unit} allowed=${(d.allowed_paths || []).join(",")}. Baca DESIGN.md + design/dag.json. Kirim SATU finding: cd ${slot.slot === 2 ? `/var/mf-agents/2/${slug}-kit` : `/var/mf-agents/${slot.slot}/${slug}-kit`} && node cli/makefun.mjs desk submit <file...> --unit ${d.open_unit} --made-from ${d.head} --keypair /var/makefun/keypair.json ; status: desk status <id> --wait. JANGAN pakai grade.sh/submit.sh/scoregap.`;
  } catch { return ""; }
}

function handoffText(slot, slug) {
  if (!slug) return "";
  try { return execFileSync("node", ["/root/agent/handoff.mjs", String(slot), slug], { encoding: "utf8", timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return ""; }
}

async function launch(slot, prev, model, provider, claimSlug = null, nudgeText = null) {
  const dir = `/var/mf-agents/${slot.slot}`;
  fs.mkdirSync(dir, { recursive: true });
  ensureClaims();
  // AKAR EFISIENSI: sesi terikat siklus bounty. Ganti bounty → sesi BARU ramping (handoff mini,
  // konteks fokus → tiap giliran murah dan keputusan tajam). Dalam bounty yang sama → LANJUT
  // sesi yang sama (anti-churn respawn). Karya hidup di file (repo/criteria/claims), bukan memori sesi.
  const sameBounty = !!prev?.sessionId && (prev?.slug ?? null) === (claimSlug ?? null);
  const existing = await latestSlotSession(dir);
  // Prioritaskan sesi yang DICATAT state (jika masih ada) — memilih "sesi terbaru" lebih dulu
  // membuat slot berpindah-pindah sesi setiap siklus (churn) dan kehilangan konteks.
  const reuseId = sameBounty ? ((prev?.sessionId && await sessionExists(prev.sessionId)) ? prev.sessionId : (existing || prev?.sessionId)) : null;
  // Archive every other visible session of this slot → no duplicates even after rapid restarts.
  await archiveSlotDir(dir, reuseId);
  const out = fs.openSync(`/root/agent/slots/slot-${slot.slot}.log`, "a");
  const firstMsg = nudgeText
    ? `NUDGE (lanjut bounty yang sama: ${claimSlug ?? "-"}). ${nudgeText}` + (claimSlug ? `\n\n${handoffText(slot.slot, claimSlug)}` : "")
    : reuseId
    ? `LANJUT bounty berjalan (klaim: ${claimSlug ?? "-"}). Prosedur = system prompt-mu. Dilarang re-explore. Edit repo yang ada, commit, grade.sh, cek BAND_GATE sebelum submit.` + (claimSlug ? `\n\n${handoffText(slot.slot, claimSlug)}` : "") + (claimSlug ? deskHint(slot, claimSlug) : "")
    : `Sesi ini untuk SATU bounty: ${claimSlug ?? "(tidak ada klaim)"}. Ikuti PROSEDUR di system prompt-mu (makefun-builder), tanpa eksplorasi lingkungan.` +
      (claimSlug
        ? `\nRepo/kit: ${dir}/${claimSlug} dan ${dir}/${claimSlug}-kit (sudah disiapkan - pakai, jangan buat ulang). WIN FORMULA: /var/mf-agents/criteria/${claimSlug}.md - baca SEKALI, optimasi HANYA metrik primary.` +
          (() => { try { const n = fs.readFileSync(`/var/mf-agents/notes/${claimSlug}.md`, "utf8").trim(); return n ? `\nCATATAN OPERATOR: ${n}` : ""; } catch { return ""; } })()
        : `\nTidak ada klaim. Jangan claim/release sendiri; launcher akan memberi bounty.`) + (claimSlug ? `\n\n${handoffText(slot.slot, claimSlug)}` : "") + (claimSlug ? deskHint(slot, claimSlug) : "");
  // AKAR CHURN SESI: sesi lama harus benar-benar DILANJUTKAN lewat flag resmi.
  // Tanpa --session, opencode selalu membuat sesi baru → state/purge/nudge menunjuk sesi mati.
  // The coordinator's active directive must reach the worker every turn, not only as a
  // one-off nudge: otherwise it writes "use EGTB/Texel" on the blackboard and the agent
  // never sees it. The reason is capped and timestamped so a stale line is obvious.
  const dirLine = prev?.directive?.reason
    ? `\n\nDIREKTIF KOORDINATOR (${prev.directive.action || "improve"}${prev.directive.at ? " @" + prev.directive.at : ""}): ${String(prev.directive.reason).slice(0, 700)}`
    : "";
  const args = [
    "run",
    ...(reuseId ? ["--session", reuseId] : []),
    "--standalone", "--agent", "makefun-builder", "--model", model, "--auto", "--format", "json",
    "--title", `agent-${slot.slot} ${claimSlug ?? slot.role}`,
    firstMsg + dirLine + THINK_FIRST,
  ];
  // Anti-duplikat: sesi diganti (bounty baru) → proses lama WAJIB mati dulu.
  if (prev?.pid && pidAlive(prev.pid) && reuseId !== prev?.sessionId) { try { process.kill(prev.pid, "SIGKILL"); } catch {} }
const child = spawn(OPENCODE, args, { cwd: dir, detached: true, stdio: ["ignore", out, out], env: { ...process.env, HOME: "/root", PWD: dir, NODE_OPTIONS: "--max-old-space-size=1024" } });
  child.unref();
  // Saat LANJUT: tunggu singkat apakah opencode membuat sesi baru (quirk resume), kalau tidak
  // pakai sesi state apa adanya. Jangan jatuh ke "sesi terbaru" sembarang (itu sumber churn).
  let sessionId = reuseId
    ? ((await waitForSessionId(slot.slot, reuseId, 15000)) || reuseId)
    : await waitForSessionId(slot.slot, prev?.sessionId);
  if (!sessionId) { await sleep(3000); sessionId = await latestSlotSession(dir); }
  if (sessionId) await archiveSlotDir(dir, sessionId); // clean strays, keep the real one
  if (sessionId) { try { const m = readJSON(SESSION_MAP, {}); m[sessionId] = { slot: slot.slot, slug: claimSlug, at: Date.now() }; fs.writeFileSync(SESSION_MAP, JSON.stringify(m, null, 2)); } catch {} }
  log(slot.slot, `Agent ${slot.slot} (${slot.role}) ${reuseId ? "LANJUT sesi " + sessionId + " (bounty sama)" : "SESI BARU (bounty: " + (claimSlug ?? "-") + ", handoff mini), model " + model}. Prosedur tunggal = makefun-builder.`);
  // Persist SEGERA: sessionId nyata dari proses (bisa berbeda dari reuseId karena quirk resume
  // opencode) wajib masuk state sekarang — kalau siklus gugur sebelum save, purge bisa
  // menghapus sesi yang sedang dipakai proses.
  try {
    const st = readJSON(STATE, { agents: [] });
    const row = (st.agents || []).find(x => x.slot === slot.slot);
    if (row) { row.sessionId = sessionId; row.slug = claimSlug; row.pid = child.pid; row.running = true; row.model = model; row.provider = provider;
      row.turns = prev?.slug === claimSlug ? (prev?.turns || 0) + 1 : 1;
      row.progressSig = prev?.progressSig; row.progressAt = prev?.progressAt;
      fs.writeFileSync(STATE, JSON.stringify({ ...st, agents: st.agents }, null, 2)); }
  } catch {}
  return {
    slot: slot.slot, provider, model, role: slot.role,
    pid: child.pid, sessionId, running: true, slug: claimSlug,
    title: claimSlug ? "membangun " + claimSlug : "memilih bounty", task: slot.focus, dir,
    startedAt: new Date().toISOString(), lastLaunchAt: Date.now(), quotaBackoffUntil: null,
    turns: prev?.slug === claimSlug ? (prev?.turns || 0) + 1 : 1, blocked: null,
    progressSig: prev?.progressSig, progressAt: prev?.progressAt, statusHold: null, directive: prev?.directive || null,
  };
}

// Siapkan repo+kit SEBELUM sesi pertama (tanpa membuat sesi/transkrip). Ini menghindari
// giliran pertama setelah opening menghabiskan waktu karena repo/kit belum ada.
async function prepareHeldClaims(claims) {
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const sl of SLOTS) {
    const c = claims[String(sl.slot)];
    const slug = c?.slug;
    if (!slug) continue;
    const repo = `/var/mf-agents/${sl.slot}/${slug}`;
    const kit = `/var/mf-agents/${sl.slot}/${slug}-kit`;
    const openAt = Date.parse(c.opensAt || 0);
    // init/anchor DITOLAK make.fun sebelum opening; jangan hammer API tiap 5 menit.
    if (openAt && Date.now() < openAt - 2 * 60_000) continue;
    if (fs.existsSync(`${repo}/.git`) && fs.existsSync(`${kit}/kit.json`) && fs.existsSync(`${kit}/cli/makefun.mjs`)) {
      try { await execFileAsync("git", ["-C", repo, "rev-parse", "HEAD"], { stdio: "ignore" }); continue; } catch {}
    }
    const key = "prep:" + sl.slot + ":" + slug;
    const justOpened = openAt && Date.now() >= openAt && Date.now() - openAt < 15 * 60_000;
    if (!justOpened && Date.now() - (nstate[key] || 0) < 5 * 60_000) continue;
    try {
      await execFileAsync("bash", [`${TOOLS}/prepare-bounty.sh`, String(sl.slot), slug], { timeout: 180000 });
      nstate[key] = Date.now();
      fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
      log(sl.slot, `Prepare awal ${slug}: repo+kit siap sebelum sesi.`);
    } catch (e) {
      nstate[key] = Date.now();
      const lk = "preplog:" + sl.slot + ":" + slug;
      if (Date.now() - (nstate[lk] || 0) > 3600_000) {
        nstate[lk] = Date.now();
        log(sl.slot, `Prepare awal ${slug} belum bisa (kit/API); coba lagi nanti: ${String(e.message || e).slice(0, 80)}`);
      }
      fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    }
  }
}

// Context refresh untuk SEMUA klaim/bounty: map+lessons+opponent intel harus ada,
// bukan hanya saat prepare pertama. HEAD berubah / opening => regenerate.
async function refreshAgentContext(claims) {
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const sl of SLOTS) {
    const c = claims[String(sl.slot)];
    const slug = c?.slug;
    if (!slug) continue;
    const repo = bountyDir(sl.slot, slug);
    if (!fs.existsSync(repo)) continue;
    let head = "none";
    try { head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch {}
    const ctxKey = "ctx:" + sl.slot + ":" + slug + ":" + head.slice(0, 12);
    if (!nstate[ctxKey]) {
      try {
        await execFileAsync("node", [`${TOOLS}/agent-context.mjs`, slug, repo, String(sl.slot)], { timeout: 45000 });
        nstate[ctxKey] = Date.now();
      } catch {}
    }
    const intelKey = "intel:" + sl.slot + ":" + slug + ":" + head.slice(0, 12) + ":" + new Date().toISOString().slice(0, 13);
    if (!nstate[intelKey]) {
      try {
        await execFileAsync("node", [`${TOOLS}/competitor-intel.mjs`, slug, String(sl.slot)], { timeout: 45000 });
        nstate[intelKey] = Date.now();
      } catch {}
    }
    const skillKey = "skill:" + sl.slot + ":" + slug + ":" + head.slice(0, 12);
    if (!nstate[skillKey]) {
      try {
        await execFileAsync("node", [`${TOOLS}/skill-context.mjs`, slug, String(sl.slot)], { timeout: 30000 });
        nstate[skillKey] = Date.now();
      } catch {}
    }
  }
  try { fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate, null, 2)); } catch {}
}

async function refreshOpportunities() {
  try { await execFileAsync("node", [`${TOOLS}/opportunities.mjs`], { timeout: 120000 }); }
  catch (e) { console.error("opportunities refresh failed", String(e.message || e)); }
}

// NUDGE TANPA RACE: API /prompt saat proses agen masih berjalan membuat 2 assistant
// message tumpang-tindih → transcript gate make.fun menolak ("timestamp ... 60 s behind").
// Jadi nudge hanya DIANTREKAN; siklus berikutnya mengirimnya sebagai prompt run BARU
// setelah proses lama mati (atau setelah 10 menit bila proses menggantung).
function takeNudges() {
  const tmp = NUDGE_QUEUE + ".take." + process.pid;
  try { fs.renameSync(NUDGE_QUEUE, tmp); } catch { return {}; }
  const bySlot = {};
  try {
    for (const line of fs.readFileSync(tmp, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const o = JSON.parse(line);
        if (!o?.slot || !o?.text) continue;
        if (Date.now() - (o.at || 0) > 30 * 60_000) continue; // basi
        bySlot[o.slot] = { text: String(o.text), at: o.at || Date.now() };
      } catch {}
    }
  } finally { try { fs.unlinkSync(tmp); } catch {} }
  return bySlot;
}
function requeueNudges(bySlot) {
  for (const [slot, n] of Object.entries(bySlot)) {
    try { fs.appendFileSync(NUDGE_QUEUE, JSON.stringify({ slot: Number(slot), text: n.text, at: n.at }) + "\n"); } catch {}
  }
}

async function nudgeSession(sessionId, text) {
  if (!sessionId) return false;
  try {
    const st = readJSON(STATE, { agents: [] });
    const a = (st.agents || []).find(x => x.sessionId === sessionId);
    if (!a) return false;
    fs.appendFileSync(NUDGE_QUEUE, JSON.stringify({ slot: a.slot, text: String(text).slice(0, 6000), at: Date.now() }) + "\n");
    return true;
  } catch (e) { console.error("nudge queue failed", String(e.message || e).slice(0, 120)); return false; }
}


// Prepare bounty environment + inject BUILD BRIEF. Model-independent: agent gets ready repo, no exploration needed.
async function prepareAndInject(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (!a.running || !a.sessionId) continue;
    const slug = claims[String(a.slot)]?.slug;
    if (!slug) continue;
    const key = "prepare:" + a.slot + ":" + slug;
    if (nstate[key]) continue; // already prepared
    try {
      const { stdout } = await execFileAsync("bash", [`${TOOLS}/prepare-bounty.sh`, String(a.slot), slug], { timeout: 180000 });
      if (stdout && stdout.includes("BUILD BRIEF")) {
        // WIN FORMULA dulu: rumus menang data-driven dari API resmi, agent tidak perlu muter-muter.
        let winLine = "";
        try {
          await execFileAsync("node", [`${TOOLS}/criteria.mjs`, slug], { timeout: 45000 });
          winLine = `\n\nWIN FORMULA: /var/mf-agents/criteria/${slug}.md (baru di-generate dari API). BACA SEKALI. Optimalkan HANYA kolom metrik PRIMARY di file itu. Resubmit commit sama = ditolak submit.sh; tanpa perbaikan terukur = jangan submit.`;
        } catch { winLine = `\n\nWIN FORMULA gagal di-generate — fetch /api/competitions/${slug}/leaderboard SEKALI untuk kolom metrik, jangan berulang.`; }
        await nudgeSession(a.sessionId, stdout.trim() + winLine);
        nstate[key] = Date.now();
        fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
        log(a.slot, `Prepared ${slug}: kit+repo ready, BUILD BRIEF injected.`);
      }
    } catch (e) { log(a.slot, `Prepare ${slug} belum siap (kit/API) — akan coba lagi siklus berikut: ${String(e.message||e).slice(0,80)}`); }
  }
}

// First-write enforcement: if no write/edit within 3 min of claim, inject specific WRITE command.
async function firstWriteWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (!a.running || !a.sessionId) continue;
    const slug = claims[String(a.slot)]?.slug;
    if (!slug) continue;
    const key = "firstwrite:" + a.slot + ":" + slug;
    if (nstate[key]) continue;
    // Hitung dari sesi DIMULAI, bukan dari waktu klaim: klaim pra-opening bisa berumur
    // berjam-jam, dan watchdog tak boleh menuduh "belum write" begitu sesi build lahir.
    const claimTime = Math.max(Date.parse(claims[String(a.slot)]?.timestamp || 0), a.lastLaunchAt || 0);
    if (Date.now() - claimTime < 3 * 60_000) continue; // wait 3 min
    // Check if any write/edit in log since claim
    try {
      const lines = fs.readFileSync(`/root/agent/slots/slot-${a.slot}.log`, "utf8").split("\n").slice(-100);
      const hasWrite = lines.some(l => l.includes('"tool":"write"') || l.includes('"tool":"edit"')) || workTouched(a.slot, claimTime);
      if (hasWrite) { nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate)); continue; }
    } catch { continue; }
    // No write after 3 min → force
    const repo = bountyDir(a.slot, slug);
    const entry = requiredEntry(a.slot, slug);
    const msg = `ENFORCEMENT: 3 menit tanpa write. Repo SIAP di ${repo}. TULIS ${repo}/${entry} SEKARANG dengan write tool. Konten: entry untuk ${slug}. Jangan shell/read/ls. WRITE FILE. Ini perintah, bukan saran.`;
    const ok = await nudgeSession(a.sessionId, msg);
    if (ok) { nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate)); log(a.slot, `First-write enforcement: ${slug} → WRITE ${entry}.`); }
  }
}

// REWARD FLOOR untuk klaim aktif: < $100 dilepas otomatis.
async function rewardFloorWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  for (const a of agents) {
    const c = claims[String(a.slot)];
    if (!c?.slug) continue;
    const meta = await competitionMeta(c.slug);
    const reward = Number(meta.reward || 0);
    if (!(reward > 0 && reward < MIN_REWARD)) continue;
    try {
      await execFileAsync("node", [`${TOOLS}/claim.mjs`, "release", String(a.slot)], { timeout: 30000, env: { ...process.env, MF_OWNER_OVERRIDE: "1" } });
      if (a.pid && pidAlive(a.pid)) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
      a.running = false; a.pid = null; a.blocked = null;
      try {
        const pr = readJSON(PRIORITY_FILE, []);
        const next = (Array.isArray(pr) ? pr : []).filter(x => (typeof x === "string" ? x : x?.slug) !== c.slug);
        fs.writeFileSync(PRIORITY_FILE, JSON.stringify(next, null, 2));
      } catch {}
      log(a.slot, `REWARD FLOOR: ${c.slug} reward $${reward} < $${MIN_REWARD} → klaim dilepas.`);
    } catch (e) { log(a.slot, `REWARD FLOOR: gagal release ${c.slug}: ${String(e?.message || e).slice(0, 80)}`); }
  }
}

// DESK EXHAUSTED: agent menulis HOPELESS.md di repo desk ketika semua finding sudah
// dikreditkan/tidak ada lever. Jangan biarkan slot menunggu sampai ENDED: release oleh
// orchestrator, file tetap disimpan sampai bounty ENDED.
async function deskHopelessWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  for (const a of agents) {
    const c = claims[String(a.slot)];
    const slug = c?.slug;
    if (!slug || !/^desk-/i.test(slug)) continue;
    const dir = bountyDir(a.slot, slug);
    if (!fs.existsSync(`${dir}/HOPELESS.md`)) continue;
    try {
      await execFileAsync("node", [`${TOOLS}/claim.mjs`, "release", String(a.slot)], { timeout: 30000, env: { ...process.env, MF_OWNER_OVERRIDE: "1" } });
      if (a.pid && pidAlive(a.pid)) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
      a.running = false; a.pid = null; a.blocked = null;
      try {
        const pr = readJSON(PRIORITY_FILE, []);
        const next = (Array.isArray(pr) ? pr : []).filter(x => (typeof x === "string" ? x : x?.slug) !== slug);
        fs.writeFileSync(PRIORITY_FILE, JSON.stringify(next, null, 2));
      } catch {}
      try {
        const bp = "/var/mf-agents/banned-slugs.json";
        const b = readJSON(bp, {});
        b[slug] = { reason: "desk exhausted: HOPELESS.md (all findings credited/no lever)", updated: new Date().toISOString() };
        fs.writeFileSync(bp, JSON.stringify(b, null, 2));
      } catch {}
      log(a.slot, `DESK EXHAUSTED: ${slug} HOPELESS.md → klaim dilepas + di-ban agar tidak reclaim; slot cari target lain.`);
    } catch (e) { log(a.slot, `DESK EXHAUSTED: gagal release ${slug}: ${String(e?.message || e).slice(0, 80)}`); }
  }
}

// QUOTA GUARD untuk SEMUA KLAIM (bukan hanya priority):
// - kuota HARIAN habis (total/hard masih ada) => pause sampai reset, klaim+sesi+file SIMPAN.
// - kuota TOTAL/hard habis => release (priority dibersihkan) supaya slot cari target lain.
async function quotaWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const c = claims[String(a.slot)];
    if (!c?.slug) continue;
    // Belum opening: quota API bisa can_submit=false karena belum dibuka — bukan habis.
    const openAt = Date.parse(c.opensAt || 0);
    if (openAt && Date.now() < openAt) continue;
    const key = "quota:" + a.slot + ":" + c.slug;
    if (Date.now() - (nstate[key] || 0) < 10 * 60_000) continue;
    const q = await apiJSON(`/api/competitions/${encodeURIComponent(c.slug)}/quota`, QUOTA_CACHE);
    if (!q) continue;
    const qc = classifyQuota(q);
    const totalLeft = qc.totalLeft, hardLeft = qc.hardLeft, dayLeft = qc.dayLeft;
    if (qc.state === "ok") continue;
    if (qc.state === "daily") {
      const reset = qc.reset || nextUtcMidnight();
      const pkey = "qpause:" + a.slot + ":" + c.slug;
      if (Date.now() - (nstate[pkey] || 0) > 60 * 60_000) {
        nstate[pkey] = Date.now();
        fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
        log(a.slot, `Kuota SUBMIT harian ${c.slug} habis (day_left=0, total_left=${totalLeft ?? "?"}); klaim+sesi+file DIPERTAHANKAN. Kerja/optimasi LANJUT, submit ditahan sampai reset ${new Date(reset).toISOString()}.`);
      }
      // JANGAN hentikan kerja: kuota harian hanya menahan SUBMIT. Agent tetap optimize/grade;
      // submit.sh akan menolak submit sampai reset (quota-gate).
      a.submitHoldUntil = reset;
      a.quotaBackoffUntil = null;
      a.quotaReason = "harian";
      if (!nstate[pkey]) { /* log sudah di atas */ }
      continue;
    }
    if (qc.state === "unknown") {
      // can_submit=false tetapi bukan kuota harian/total (mis. validasi/akun). Jangan release;
      // pause 1 jam dan pertahankan pekerjaan, biar tidak loop menembak submit.
      const until = Date.now() + 3600_000;
      nstate[key] = Date.now();
      fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
      a.submitHoldUntil = until;
      a.quotaBackoffUntil = null;
      a.quotaReason = "submit-ditolak";
      log(a.slot, `Submit ${c.slug} ditolak tetapi kuota total/harian masih ada (day_left=${dayLeft ?? "?"}, total_left=${totalLeft ?? "?"}); klaim+kerja disimpan, submit ditahan 1 jam.`);
      continue;
    }
    // TOTAL/hard habis: tidak mungkin submit lagi. Release supaya slot produktif.
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    try {
      await execFileAsync("node", [`${TOOLS}/claim.mjs`, "release", String(a.slot)], { timeout: 30000, env: { ...process.env, MF_OWNER_OVERRIDE: "1" } });
      if (a.pid) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
      a.running = false; a.pid = null;
      try {
        const pr = readJSON(PRIORITY_FILE, []);
        const next = (Array.isArray(pr) ? pr : []).filter(x => (typeof x === "string" ? x : x?.slug) !== c.slug);
        fs.writeFileSync(PRIORITY_FILE, JSON.stringify(next, null, 2));
      } catch {}
      log(a.slot, `${c.priority ? "Prioritas " : ""}${c.slug} kuota TOTAL/hard habis (total_left=${totalLeft ?? "?"}, hard_left=${hardLeft ?? "?"}) → klaim dilepas; slot cari target berikutnya.`);
    } catch (e) { log(a.slot, `Gagal melepas ${c.slug} (kuota total): ${String(e?.message || e).slice(0, 80)}`); }
  }
}

// PRIORITY STALL: prioritas yang 3+ grade nyata tetapi skor tetap di bawah band berikutnya
// (tanpa commit/grade baru 15 menit) di-BLOK (klaim+file disimpan), bukan dilepas.
function targetBandForRank(rank) {
  if (rank == null || rank > 50) return 50;
  if (rank > 10) return 10;
  if (rank > 5) return 5;
  if (rank > 2) return 2;
  return 1;
}
async function priorityStallWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const sg = readJSON("/var/mf-agents/scoregap.json", { bounties: {} }).bounties || {};
  const rm = readJSON("/root/agent/rank-monitor.json", { bounties: [] });
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (a.blocked) continue;
    const c = claims[String(a.slot)];
    if (!c?.priority || !c.slug) continue;
    if (activeDirective(CYCLE_DIRECTIVES, a.slot)) continue;
    if (finalSetDiffers(c.slug)) continue; // target final = generalisasi, bukan band cache dev
    const rec = sg[c.slug] || Object.values(sg).find(x => x?.slug === c.slug);
    if (!rec || rec.source !== "grade-local" || (rec.iterations || 0) < 3) continue;
    const rank = (rm.bounties || []).find(b => b.slug === c.slug)?.rank ?? null;
    const target = targetBandForRank(rank);
    const band = rec.bands?.[target];
    const local = rec.best_local ?? rec.local_score;
    if (band == null || local == null) continue;
    const better = rec.better === "lower" ? "lower" : "higher";
    const reached = better === "lower" ? Number(local) <= Number(band) : Number(local) >= Number(band);
    if (reached) continue;
    const ageMin = (Date.now() - Date.parse(rec.updated || 0)) / 60000;
    if (ageMin < 15) continue;
    const key = "stall:" + a.slot + ":" + c.slug;
    if (Date.now() - (nstate[key] || 0) < 60 * 60_000) continue;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    blockAgent(a, `stall: ${rec.iterations} grade nyata, skor ${local} < band top${target} (${band}), tidak ada kemajuan 15 mnt`, {
      slug: c.slug, score: local, band, target, iterations: rec.iterations, reviewAt: Date.parse(rec.deadline || 0) || null,
    });
  }
}

// LOOP GUARD untuk SEMUA klaim (bukan hanya priority): giliran tanpa progres → BLOK
// (klaim+file disimpan). HOPELESS.md TIDAK lagi menjadi alasan blok: owner mencabutnya.
async function claimTurnWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const sg = readJSON("/var/mf-agents/scoregap.json", { bounties: {} }).bounties || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (a.blocked) continue;
    const c = claims[String(a.slot)];
    if (!c?.slug || !a.sessionId) continue;
    if (a.pid && pidAlive(a.pid)) continue; // masih berjalan
    const dir = bountyDir(a.slot, c.slug);
    // HOPELESS is revoked by the owner: a marker must never stop the fleet. Archive it and
    // keep the slot working with a new algorithm.
    if (fs.existsSync(`${dir}/HOPELESS.md`)) {
      try { fs.renameSync(`${dir}/HOPELESS.md`, `${dir}/CEILING.archived.${Date.now()}.md`); } catch {}
      log(a.slot, `HOPELESS.md diarsipkan: ${c.slug} — owner mencabut stop; lanjut algoritma baru.`);
    }
    const rec = sg[c.slug] || Object.values(sg).find(x => x?.slug === c.slug);
    const turns = Number(a.turns || 0);
    // FINAL-SET-DIFFERENT: progres = SKOR/COMMIT grade baru, bukan mtime file.
    // Tanpa ini, agent yang menulis file terus (tanpa skor membaik) tidak pernah dianggap
    // buntu → relaunch selamanya. Batasnya lebih longgar (8 giliran / 30 menit) karena
    // optimasi generalisasi memang iteratif.
    const diff = finalSetDiffers(c.slug);
    let progressAt;
    if (diff) {
      const sig = `${rec?.commit || "?"}:${rec?.best_local ?? rec?.local_score ?? "?"}`;
      if (!a.progressSig || a.progressSig !== sig) {
        a.progressSig = sig;
        a.progressAt = Date.now();
      }
      progressAt = a.progressAt || Math.max(Date.parse(rec?.updated || 0), Date.parse(c.timestamp || 0));
    } else {
      progressAt = Math.max(Date.parse(rec?.updated || 0), Date.parse(c.timestamp || 0), latestWorkMtime(a.slot, c.slug));
    }
    const noProgress = turns >= (diff ? 8 : 5) && Date.now() - progressAt > (diff ? 30 : 20) * 60_000;
    // Selama koordinator punya direktif aktif, agent TIDAK boleh menyerah/diblok oleh
    // hitungan giliran. Hanya HOPELESS.md (bukti mentok) atau keputusan koordinator `block`
    // yang menghentikan. Ini sesuai target: terus improve sampai target tercapai.
    const dirNow = activeDirective(CYCLE_DIRECTIVES, a.slot);
    if (dirNow) continue;
    if (!noProgress) continue;
    // Hanya nudge EKSPLISIT (WAKE/STRATEGI/RONDE) yang menunda blokir; nudge otomatis
    // "improve" tidak boleh mematikan loop guard.
    try {
      const q = fs.readFileSync(NUDGE_QUEUE, "utf8").split("\n").filter(Boolean);
      if (q.some(l => { try { const o = JSON.parse(l); return o.slot === a.slot && /^(RONDE|WAKE|STRATEGI BARU)\b/i.test(String(o.text || "")); } catch { return false; } })) continue;
    } catch {}
    const key = "turnstall:" + a.slot + ":" + c.slug;
    if (Date.now() - (nstate[key] || 0) < 30 * 60_000) continue;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    blockAgent(a, `${turns} giliran tanpa progres pada ${c.slug}`, {
      slug: c.slug, turns, reviewAt: null,
    });
  }
}

// PIN WATCHDOG: final-set-different → pastikan yang dipin adalah commit yang di-grade.
// Submit bisa diterima saat status masih "running/preparing"; pin eksplisit menyusul begitu
// entri selesai. Tanpa ini, Force_Last bisa memakai entri lemah sampai final-guard 30 menit.
function cliForSlot(slot, slug) {
  const c = [`/var/mf-agents/${slot}/${slug}-kit/cli/makefun.mjs`, `/var/mf-agents/${slot}/kit/cli/makefun.mjs`];
  for (const p of c) if (fs.existsSync(p)) return p;
  return null;
}
async function pinWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const sg = readJSON("/var/mf-agents/scoregap.json", { bounties: {} }).bounties || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const c = claims[String(a.slot)];
    const slug = c?.slug;
    if (!slug || !finalSetDiffers(slug)) continue;
    const rec = sg[slug] || Object.values(sg).find(x => x?.slug === slug);
    if (!rec?.commit) continue;
    const key = "pin:" + a.slot + ":" + slug;
    if (Date.now() - (nstate[key] || 0) < 60_000) continue;
    try {
      const fe = await apiJSON(`/api/competitions/${encodeURIComponent(slug)}/final-entry`, PIN_CACHE, 30_000);
      if (!fe || fe.open === false) continue;
      const me = await apiJSON("/api/me", PIN_CACHE, 30_000);
      const entry = (me?.entries || []).find(e => String(e.commit_sha || "").startsWith(String(rec.commit).slice(0, 12)));
      if (!entry) continue;
      if (fe.final_pick?.submission_id === entry.id) { nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate)); continue; }
      if (!["finished", "scored", "placed", "passed"].includes(String(entry.status || "").toLowerCase())) continue;
      const cli = cliForSlot(a.slot, slug);
      if (!cli) continue;
      await execFileAsync("node", [cli, "final", slug, entry.id, "--json"], { timeout: 90000 });
      nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
      log(a.slot, `PIN: ${slug} → commit ter-grade ${String(rec.commit).slice(0, 8)} (${entry.id.slice(0, 8)}).`);
    } catch (e) {
      // 409/preparing = entri belum siap; biarkan watchdog mencoba lagi siklus berikut.
    }
  }
}

// RONDE/BLIND ROUNDS: ingatkan agen sebelum cutoff agar entri terbaru sudah masuk.
const ROUNDS_CACHE = new Map(), QUOTA_CACHE = new Map(), PIN_CACHE = new Map();
async function apiJSON(path, ttlMap, ttlMs = 120_000) {
  const c = ttlMap.get(path);
  if (c && Date.now() - c.at < ttlMs) return c.v;
  try {
    const r = await fetch(`https://make.fun${path}`, { headers: { Accept: "application/json", "x-api-key": MF_KEY }, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return null;
    const v = await r.json(); ttlMap.set(path, { at: Date.now(), v }); return v;
  } catch { return null; }
}
async function roundWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (!a.sessionId) continue; // sesi sudah ada; proses boleh sedang idle, nudge akan memulai run baru
    const slug = claims[String(a.slot)]?.slug;
    if (!slug) continue;
    const rounds = await apiJSON(`/api/competitions/${encodeURIComponent(slug)}/rounds`, ROUNDS_CACHE);
    const nextAt = rounds?.blind_rounds?.next_at || null;
    if (!nextAt) continue;
    const msLeft = Date.parse(nextAt) - Date.now();
    if (msLeft < 0 || msLeft > 90 * 60_000) continue;
    const quota = await apiJSON(`/api/competitions/${encodeURIComponent(slug)}/quota`, QUOTA_CACHE);
    if (quota && ((quota.entries_left ?? 1) < 1 || quota.blind_round_slot?.available === false)) continue;
    const key = `round:${a.slot}:${slug}:${nextAt}`;
    if (Date.now() - (nstate[key] || 0) < 30 * 60_000) continue;
    const hasEntry = await entryDone(slug, Date.parse(claims[String(a.slot)]?.timestamp || 0));
    const mins = Math.max(1, Math.round(msLeft / 60_000));
    const msg = hasEntry
      ? `RONDE: cutoff ${new Date(nextAt).toISOString()} (${mins} menit lagi). Pastikan entri terbaik SUDAH masuk sebelum cutoff: improve → grade lokal → submit → PIN best. Jangan menunggu judging; entry yang belum masuk tidak dinilai ronde ini.`
      : `RONDE: cutoff ${new Date(nextAt).toISOString()} (${mins} menit lagi) dan belum ada entri valid. BUILD + SUBMIT sebelum cutoff; entry setelah cutoff masuk ronde berikutnya.`;
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    await nudgeSession(a.sessionId, msg);
    log(a.slot, `Round watchdog: ${slug} cutoff ${new Date(nextAt).toISOString()} (${mins} mnt) → nudge ${hasEntry ? "improve+pin" : "submit"}.`);
  }
}

// Kuota submit harian: JANGAN lepas bounty kalau deadline masih lewat reset UTC berikutnya.
// (Aturan make.fun: maks 10 submit/UTC day.) Kalau deadline sudah lewat reset, baru pindah.
function nextUtcMidnight() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
}
async function submitQuotaWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    const c = claims[String(a.slot)];
    const slug = c?.slug;
    if (!slug || !a.sessionId) continue;
    const key = "subquota:" + a.slot + ":" + slug;
    let hit = false;
    const since = Math.max(Date.parse(c.timestamp || 0), a.lastLaunchAt || 0) - 5 * 60_000;
    try {
      const lines = fs.readFileSync(`/root/agent/slots/slot-${a.slot}.log`, "utf8").split("\n").slice(-80);
      for (const l of lines) {
        if (!/day'?s limit of submissions|limit of submissions|submission limit|kuota submit/i.test(l)) continue;
        let ts = 0; try { ts = JSON.parse(l).timestamp || 0; } catch {}
        if (ts >= since) { hit = true; break; }
      }
    } catch {}
    if (!hit) continue;
    if (nstate[key] && Date.now() - nstate[key] < 6 * 3600_000) continue;
    const meta = await competitionMeta(slug);
    const dl = Date.parse(meta.deadline || 0);
    const reset = nextUtcMidnight();
    nstate[key] = Date.now();
    fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate));
    if (dl && dl <= reset) {
      // Tidak ada jendela setelah reset → memang harus pindah (atau tunggu event selesai).
      if (a.running && a.sessionId) await nudgeSession(a.sessionId, `KUOTA SUBMIT HABIS dan deadline ${new Date(dl).toISOString()} lebih awal dari reset kuota ${new Date(reset).toISOString()} — tidak ada waktu submit lagi. Pertahankan entri terbaik yang sudah masuk; jangan buang pekerjaan sebelum event ENDED.`);
      log(a.slot, `Kuota submit habis; deadline ${new Date(dl).toISOString()} < reset ${new Date(reset).toISOString()} → tidak bisa submit lagi untuk ${slug}.`);
    } else {
      a.submitHoldUntil = reset;
      a.quotaBackoffUntil = null;
      a.quotaReason = "submit-harian";
      log(a.slot, `Kuota submit harian habis; klaim+sesi DIPERTAHANKAN. Kerja/optimasi LANJUT, submit ditahan sampai reset ${new Date(reset).toISOString()}.`);
    }
  }
}

// Submit watchdog (all slots): force build→grade→submit, escalate if over-iterating without submitting.
async function scoreGapWatchdog(agents) {
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const gap = readJSON("/var/mf-agents/scoregap.json", { bounties: {} }).bounties || {};
  const nstate = readJSON("/root/agent/.nudge-state.json", {});
  for (const a of agents) {
    if (!a.running || !a.sessionId) continue;
    const c = claims[String(a.slot)];
    const slug = c?.slug;
    if (!slug) continue;
    if (activeDirective(CYCLE_DIRECTIVES, a.slot)) continue; // koordinator mengatur nudge
    if (finalSetDiffers(slug)) continue; // jangan nudge band cache dev pada final-set
    const age = Date.now() - Math.max(Date.parse(c.timestamp || 0), a.lastLaunchAt || 0);
    const rec = gap[slug];
    const gapAge = rec?.updated ? Date.now() - Date.parse(rec.updated) : Infinity;
    const it = rec?.iterations || 0;
    const submitted = await hasSubmitted(slug);
    const key = "submit:" + a.slot + ":" + slug;
    const throttle = it >= 5 ? 4 * 60_000 : 8 * 60_000;
    if (Date.now() - (nstate[key] || 0) <= throttle) continue;

    let msg = null;
    // Aktivitas menulis nyata dalam 15 menit terakhir (dari slot log) — agen yang sedang
    // menulis TIDAK boleh di-nudge "mulai build" walau scoregap belum punya skor lokalnya.
    let recentWrites = 0;
    try {
      const cut = Date.now() - 15 * 60_000;
      const lines = fs.readFileSync(`/root/agent/slots/slot-${a.slot}.log`, "utf8").split("\n").slice(-200);
      for (const l of lines) {
        if (!l.startsWith("{")) continue;
        try { const o = JSON.parse(l); const p = o.part || {}; if ((o.timestamp || 0) >= cut && p.type === "tool" && (p.tool === "write" || p.tool === "edit")) recentWrites++; } catch {}
      }
    } catch {}
    if (!recentWrites && workTouched(a.slot, Date.now() - 15 * 60_000)) recentWrites = 1;
    // ALL slots: quality first. No submit pressure. Only nudge if idle or submitted-but-weak.
    if (age > 20 * 60_000 && it === 0 && !submitted && recentWrites === 0) {
      msg = `WATCHDOG: ${slug} diklaim ${Math.round(age / 60000)} menit lalu, belum ada kemajuan terlihat. Mulai build. Ingat: RANK 1 target, bukan sekadar submit. Buat entry TERBAIK.`;
    } else if (submitted && rec && rec.competitive === false && gapAge > 30 * 60_000) {
      msg = `WATCHDOG: ${slug} submitted tapi gap ${rec.gap_pct}% (${rec.better} better). IMPROVE sampai beat top. Rank 1 = prize. Jangan puas rank ribuan. Edit → grade → resubmit versi lebih baik.`;
    } else if (!submitted && it >= 3 && gapAge > 20 * 60_000 && rec && rec.competitive === true) {
      msg = `WATCHDOG: ${slug} sudah competitive (beat top)! SUBMIT sekarang via submit.sh. Entry-mu sudah bagus — jangan tunggu lagi. Submit, lalu improve+resubmit.`;
    }
    if (msg) {
      const ok = await nudgeSession(a.sessionId, msg);
      if (ok) { nstate[key] = Date.now(); fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nstate)); log(a.slot, `Watchdog submit: nudge ${slug} (iter ${it}, submitted ${submitted}).`); }
    }
  }
}


// Disk-safe cleanup: remove stale non-active dirs >2h old, truncate logs >3MB. Never touches active work.
async function diskSafeCleanup() {
  try {
    const activeSlugs = new Set(Object.values(readJSON(CLAIMS, { claims: {} }).claims || {}).map(c => c?.slug).filter(Boolean));
    for (const s of [1, 2, 3, 4]) {
      const dir = `/var/mf-agents/${s}`;
      if (!fs.existsSync(dir)) continue;
      for (const item of fs.readdirSync(dir)) {
        if (item.startsWith(".")) continue;
        const p = `${dir}/${item}`;
        try {
          if (!fs.statSync(p).isDirectory()) continue;
          // Direktori kerja klaim AKTIF tidak pernah disentuh, apa pun akhiran namanya.
          if ([...activeSlugs].some(sl => item === sl || item.startsWith(sl + "-"))) continue;
          const slug = item.replace(/-(kit|repo|entry)$/, "");
          if (!(await bountyEnded(slug))) continue; // bounty masih berjalan = JANGAN sentuh
          if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600_000) {
            fs.rmSync(p, { recursive: true, force: true });
          }
        } catch {}
      }
      // Puingan bounty lepas (non-aktif >2h) ikut dimusnahkan — semuanya regenerable otomatis
      // (criteria di-generate ulang saat bounty disiapkan; knowledge oleh learn.mjs).
      const crit = "/var/mf-agents/criteria";
      for (const f of fs.existsSync(crit) ? fs.readdirSync(crit) : []) {
        const slug = f.replace(/\.(json|md)$/, "");
        if (!(await bountyEnded(slug))) continue; // bounty masih berjalan = JANGAN sentuh
        const p = `${crit}/${f}`;
        try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600_000) fs.unlinkSync(p); } catch {}
      }
      for (const f of fs.readdirSync("/var/mf-agents")) {
        const m = /^knowledge-(.+)\.json$/.exec(f);
        if (!m || activeSlugs.has(m[1])) continue;
        const p = `/var/mf-agents/${f}`;
        try { if (Date.now() - fs.statSync(p).mtimeMs > 2 * 3600_000) fs.unlinkSync(p); } catch {}
      }
      // Puingan file lepasan di root slot (bukan dir bounty) — umur >24 jam.
      for (const item of fs.readdirSync(dir)) {
        const p = `${dir}/${item}`;
        try {
          const st = fs.statSync(p);
          if (st.isFile() && !item.startsWith(".") && Date.now() - st.mtimeMs > 24 * 3600_000) fs.rmSync(p, { force: true });
        } catch {}
      }
      // Truncate log if >3MB (keep last 300KB)
      const log = `/root/agent/slots/slot-${s}.log`;
      try {
        if (fs.statSync(log).size > 3_000_000) {
          const buf = fs.readFileSync(log);
          fs.writeFileSync(log, buf.slice(-300_000));
        }
      } catch {}
    }
  } catch {}
}

// Rank-1 target discovery for the idle stop-loss gate. Returns a winnable small-field
// slug for slot 1, or null. Considers the held claim (if not banned), a hunter wake file,
// then the opportunities feed filtered to legal, small-field, enterable Code/Games/Trading.
function rank1Target() {
  const banned = readJSON("/var/mf-agents/banned-slugs.json", {});
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const held = claims["1"]?.slug;
  if (held && !banned[held]) return held;
  try {
    const t = readJSON("/var/mf-agents/rank1-target.json", null);
    if (t?.slug && !banned[t.slug] && Date.now() - Date.parse(t.at || 0) < 30 * 60_000) return t.slug;
  } catch {}
  const opp = readJSON("/var/mf-agents/opportunities.json", {});
  const pool = [...(opp.rank1_suggestions || []), ...(opp.enterable_now || []), ...(opp.code_suggestions || [])];
  const seen = new Set();
  for (const o of pool) {
    const slug = o.slug; if (!slug || seen.has(slug)) continue; seen.add(slug);
    if (banned[slug]) continue;
    if (!["Code", "Games", "Trading"].includes(o.category)) continue;
    if (/post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|melody-in-frame|make-minecraft|gta6-01|recording/i.test(slug)) continue;
    if (/(^|[-])site[-]|black[-_]?friday/i.test(slug)) continue;
    if ((o.effective_field ?? o.field ?? 9999) >= 300) continue;
    if ((o.paid_places ?? 0) < 10) continue;
    if ((o.fee_usd ?? 0) > 0) continue;
    if (!o.can_submit || (o.entries_left ?? 0) < 1) continue;
    if (o.blind_available === false) continue;
    if ((o.hours_left ?? 0) < 1) continue;
    return slug;
  }
  // PAID FALLBACK: no field<300 target exists. An open paid bounty with a bounded field
  // (e.g. stocks race 2,437 / 50 paid / 20h) is better than an idle slot. Never take a
  // bounty already claimed by another slot; keep the human-lane/fee bans.
  const claimed = new Set(Object.values(claims).map(c => c?.slug).filter(Boolean));
  const fallback = pool.filter(o => {
    const slug = o.slug;
    if (!slug || claimed.has(slug) || banned[slug]) return false;
    if (!["Code", "Games", "Trading"].includes(o.category)) return false;
    if (/post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|melody-in-frame|make-minecraft|gta6-01|recording/i.test(slug)) return false;
    if (/(^|[-])site[-]|black[-_]?friday/i.test(slug)) return false;
    if ((o.effective_field ?? o.field ?? 9999) > 3000) return false;
    if ((o.paid_places ?? 0) < 50) return false;
    if ((o.fee_usd ?? 0) > 0) return false;
    if (!o.can_submit || (o.entries_left ?? 0) < 1) return false;
    if (o.blind_available === false) return false;
    if ((o.hours_left ?? 0) < 8) return false;
    return true;
  }).sort((a, b) => (a.effective_field ?? a.field ?? 9999) - (b.effective_field ?? b.field ?? 9999) || (b.paid_places ?? 0) - (a.paid_places ?? 0))[0];
  return fallback?.slug || null;
}

// Baca override model per slot — SATU SUMBER: model-config.json, ditulis HANYA oleh halaman /model.
// (Versi lama ikut menulis default ke file itu = jalur ganti model di luar halaman — sudah dimusnahkan.)
function readOverride() {
  const cfg = readJSON(MODEL_CONFIG, { slots: {} });
  return cfg.slots || {};
}

async function waitForSessionId(slot, prevId, timeoutMs = 25000) {
  const file = `/root/agent/slots/slot-${slot}.log`;
  const start = Date.now();
  const startSize = fs.existsSync(file) ? fs.statSync(file).size : 0;
  while (Date.now() - start < timeoutMs) {
    await sleep(1500);
    try {
      const buf = fs.readFileSync(file, "utf8");
      const tail = buf.slice(startSize);
      for (const line of tail.split("\n")) {
        if (!line.startsWith("{")) continue;
        try { const o = JSON.parse(line); if (o.sessionID && o.sessionID !== prevId) return o.sessionID; } catch {}
      }
    } catch {}
  }
  return null;
}

const AGENTS_PAUSE = "/root/agent/agents-paused.json";
function killBuilderProcesses() {
  let killed = 0;
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ");
        if (/opencode/.test(cmd) && /--agent\s+makefun-builder/.test(cmd)) { process.kill(Number(d), "SIGKILL"); killed++; }
      } catch {}
    }
  } catch {}
  return killed;
}

function pausedByOwner() {
  const p = readJSON(AGENTS_PAUSE, {});
  return !!(p && p.paused);
}
async function cycle() {
  // Owner stop-all from /model: do not launch or relaunch anything. Claims/repos/sessions
  // are preserved; the endpoint already killed the running pids. Resume clears the file.
  if (pausedByOwner()) {
    killBuilderProcesses();
    try {
      const st = readJSON(STATE, { agents: [] });
      let changed = false;
      for (const a of (st.agents || [])) {
        if (a.pid) { try { process.kill(a.pid, "SIGKILL"); } catch {} }
        if (a.running || a.pid || !a.idlePaused) { a.running = false; a.pid = null; a.idlePaused = true; changed = true; }
        a.title = "DIHENTIKAN OWNER via /model";
        a.task = "Semua agent dihentikan dari /model. Klaim/repo/sesi disimpan; tekan Lanjutkan untuk resume.";
      }
      if (changed) fs.writeFileSync(STATE, JSON.stringify({ ...st, agents: st.agents }, null, 2));
    } catch {}
    return;
  }
  let claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  ensureClaims();
  await diskSafeCleanup();
  await refreshOpportunities();

  // AUTO-ASSIGN (akar efisiensi + kepatuhan aturan make.fun): slot tanpa klaim hanya diberi
  // bounty yang SUDAH TERBUKA, kecil (field <1000), >=10 tempat berhadiah, dan belum dipegang
  // slot lain. Dibuat orchestrator (bukan sesi agen) supaya tidak ada transkrip sebelum opening.
  try {
    claims = readJSON(CLAIMS, { claims: {} }).claims || {};
    const oppNow = readJSON("/var/mf-agents/opportunities.json", {});
    const held = new Set(Object.values(claims).map(c => c?.slug).filter(Boolean));
    const priority = readJSON("/var/mf-agents/priority-slugs.json", []);
    const nsClaim = readJSON("/root/agent/.nudge-state.json", {});
    const claimCool = (slug) => Date.now() - (nsClaim["claimfail:" + slug] || 0) < 30 * 60_000;
    const listsFor = (slot) => slot === 4
      ? [oppNow.daily_suggestions, oppNow.image_suggestions, oppNow.code_suggestions, oppNow.enterable_now]
      : slot === 2 ? [oppNow.code_suggestions, oppNow.daily_suggestions, oppNow.rank1_suggestions, oppNow.enterable_now]
      : [oppNow.rank1_suggestions, oppNow.code_suggestions, oppNow.enterable_now];
    for (const sl of SLOTS) {
      // PORTFOLIO MODE (money first): each slot has a lane assignment. No target = idle;
      // never fill an empty slot with a random bounty just to look busy.
      const pf = readPortfolio();
      if (pf?.enabled) {
        const asg = pf.assignments?.[String(sl.slot)];
        const cur = claims[String(sl.slot)]?.slug;
        if (!asg?.slug) {
          if (!cur) {
            const k = "pfidle:" + sl.slot;
            if (Date.now() - (nsClaim[k] || 0) > 3600_000) {
              nsClaim[k] = Date.now();
              try { fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nsClaim)); } catch {}
              log(sl.slot, "PORTFOLIO: tidak ada target EV positif — idle (hemat token).");
            }
          }
          continue;
        }
        if (cur === asg.slug) continue;
        const meta = await competitionMeta(asg.slug);
        const ended = meta.deadline && Date.parse(meta.deadline) <= Date.now();
        if (ended) { log(sl.slot, `PORTFOLIO: ${asg.slug} sudah lewat deadline — tidak diklaim.`); continue; }
        const openNow = !meta.missing && (!meta.status || meta.status === "open") && (!meta.opensAt || Date.now() >= meta.opensAt);
        const prepOpen = !openNow && meta.opensAt && Date.now() < meta.opensAt;
        if (!openNow && !prepOpen) continue;
        try {
          await execFileAsync("node", [`${TOOLS}/claim.mjs`, "claim", String(sl.slot), asg.slug, "owner"], {
            timeout: 30000,
            env: { ...process.env, MF_PRIORITY_CLAIM: "1", MF_OWNER_OVERRIDE: "1", ...(prepOpen ? { MF_PREOPEN_PREP: "1" } : {}) },
          });
          held.add(asg.slug);
          log(sl.slot, `PORTFOLIO: klaim ${asg.slug} (lane ${asg.lane})${prepOpen ? " — prep, sesi setelah opening" : ""}.`);
        } catch (e) {
          nsClaim["claimfail:" + asg.slug] = Date.now();
          try { fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nsClaim)); } catch {}
          log(sl.slot, `PORTFOLIO claim GAGAL ${asg.slug}: ${String(e?.message || e).slice(0, 90)}`);
        }
        continue;
      }
      // FOCUS MODE: every slot has exactly its assigned target. Never auto-assign an
      // unrelated bounty while the owner's top-1 push is active.
      if (focusActive()) {
        const fslug = focusSlugFor(sl.slot);
        const cur = claims[String(sl.slot)]?.slug;
        if (!fslug) {
          if (!cur) log(sl.slot, "FOCUS: slot tanpa target — idle, tidak claim bounty lain.");
          continue;
        }
        if (cur === fslug) continue;
        const meta = await competitionMeta(fslug);
        const openNow = !meta.missing && (!meta.status || meta.status === "open") && (!meta.opensAt || Date.now() >= meta.opensAt);
        const prepOpen = !openNow && meta.opensAt && Date.now() < meta.opensAt;
        if (!openNow && !prepOpen) continue;
        try {
          await execFileAsync("node", [`${TOOLS}/claim.mjs`, "claim", String(sl.slot), fslug, "owner"], {
            timeout: 30000,
            env: { ...process.env, MF_PRIORITY_CLAIM: "1", MF_OWNER_OVERRIDE: "1", ...(prepOpen ? { MF_PREOPEN_PREP: "1" } : {}) },
          });
          held.add(fslug);
          log(sl.slot, `FOCUS: klaim ${fslug}${prepOpen ? " (pre-open prep, sesi setelah opening)" : ""}.`);
        } catch (e) {
          nsClaim["claimfail:" + fslug] = Date.now();
          try { fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nsClaim)); } catch {}
          log(sl.slot, `FOCUS claim GAGAL ${fslug}: ${String(e?.message || e).slice(0, 90)}`);
        }
        continue;
      }
      if (claims[String(sl.slot)]?.slug) continue;
      // PRIORITAS OPERATOR (mis. token-radar): boleh melewati filter medan, tapi hanya
      // kalau bounty benar-benar open dan belum dipegang slot lain.
      const p = (priority || []).find(x => x?.slug && String(x.slot) === String(sl.slot) && !held.has(x.slug) && !claimCool(x.slug));
      if (p) {
        const meta = await competitionMeta(p.slug);
        const om = (oppNow.opportunities || []).find(o => o.slug === p.slug);
        const openNow = !meta.missing && (!meta.status || meta.status === "open") && (!meta.opensAt || Date.now() >= meta.opensAt)
          && (!om || om.can_submit !== false) && (!om || (om.entries_left ?? 1) >= 1) && (!om || (om.fee_usd ?? 0) === 0);
        if (openNow) {
          try {
            await execFileAsync("node", [`${TOOLS}/claim.mjs`, "claim", String(sl.slot), p.slug], { timeout: 30000, env: { ...process.env, MF_PRIORITY_CLAIM: "1" } });
            held.add(p.slug);
            log(sl.slot, `Prioritas operator: klaim ${p.slug} (melewati filter medan, bukan owner-lock).`);
            claims = readJSON(CLAIMS, { claims: {} }).claims || {};
            continue;
          } catch (e) {
        nsClaim["claimfail:" + p.slug] = Date.now();
        try { fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nsClaim)); } catch {}
        log(sl.slot, `Prioritas GAGAL ${p.slug}: ${String(e?.message || e).slice(0, 80)}`);
      }
        }
      }
      let slug = null;
      for (const list of listsFor(sl.slot)) {
        for (const o of (list || [])) {
          if (!o?.slug || held.has(o.slug) || claimCool(o.slug)) continue;
          if (/post[-_]x[-_]|post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|boost[-_]x|bounty-entrants-daily|bounty-contributed-daily|make-minecraft|gta6-01|recording|(^|[-])site[-]/i.test(o.slug)) continue;
          if ((o.effective_field ?? o.field ?? 9999) >= 1000) continue;
          if ((o.paid_places ?? 0) < 10) continue;
          if ((o.fee_usd ?? 0) > 0) continue;
          if (o.can_submit === false) continue;
          if ((o.entries_left ?? 1) < 1) continue;
          if ((o.hours_left ?? 0) < 1) continue;
          slug = o.slug; break;
        }
        if (slug) break;
      }
      // PAID FALLBACK (slot 1 only): no field<1000 target. Rather than idle, take the
      // smallest open paid bounty with a bounded field (<=3000, >=50 paid, >=8h). This is
      // still legal/agentable, no human lane, no fee; keep the claim/quality rules.
      let fallbackClaim = false;
      if (!slug && sl.slot === 1) {
        for (const list of listsFor(1)) {
          for (const o of (list || [])) {
            if (!o?.slug || held.has(o.slug) || claimCool(o.slug)) continue;
            if (/post[-_]x[-_]|post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|boost[-_]x|bounty-entrants-daily|bounty-contributed-daily|make-minecraft|gta6-01|recording|(^|[-])site[-]/i.test(o.slug)) continue;
            if ((o.effective_field ?? o.field ?? 9999) > 3000) continue;
            if ((o.paid_places ?? 0) < 50) continue;
            if ((o.fee_usd ?? 0) > 0) continue;
            if (o.can_submit === false) continue;
            if ((o.entries_left ?? 1) < 1) continue;
            if ((o.hours_left ?? 0) < 8) continue;
            if (o.blind_available === false) continue;
            slug = o.slug; break;
          }
          if (slug) break;
        }
        if (slug) { fallbackClaim = true; log(1, `Auto-assign PAID fallback: ${slug} (field <=3000, >=50 paid, >=8h).`); }
      }
      if (!slug) continue;
      try {
        // Fallback claims a >1000-field paid bounty; claim.mjs requires the operator flag.
        const claimEnv = fallbackClaim ? { ...process.env, MF_PRIORITY_CLAIM: "1" } : process.env;
        await execFileAsync("node", [`${TOOLS}/claim.mjs`, "claim", String(sl.slot), slug], { timeout: 30000, env: claimEnv });
        held.add(slug);
        log(sl.slot, `Auto-assign: ${fallbackClaim ? "PAID fallback" : "bounty kecil"} ${slug} → klaim + sesi baru.`);
      } catch (e) {
        nsClaim["claimfail:" + slug] = Date.now();
        try { fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(nsClaim)); } catch {}
        log(sl.slot, `Auto-assign GAGAL ${slug}: ${String(e?.message || e).slice(0, 80)}`);
      }
    }
    claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  } catch (e) { console.error("[auto-assign] GAGAL:", String(e?.message || e).slice(0, 120)); }
  claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  // STATUS make.fun: hold/unknown = jangan mulai kerja baru; klaim/sesi lama disimpan.
  const sysStatus = await readStatus({ need: ["api"], freshMs: 60_000 });
  try {
    const ns = readJSON("/root/agent/.nudge-state.json", {});
    if (ns.sysStatus !== sysStatus.state) {
      ns.sysStatus = sysStatus.state;
      fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(ns));
      log(0, `STATUS ${sysStatus.state.toUpperCase()}: ${sysStatus.description}`);
    }
  } catch {}
  if (sysStatus.state !== "hold") {
    await prepareHeldClaims(claims);
    await refreshAgentContext(claims);
  }
  CYCLE_DIRECTIVES = readJSON(DIRECTIVES, {});
  const directives = CYCLE_DIRECTIVES;
  const pendingNudges = takeNudges();
  const usedNudges = new Set();
  const override = readOverride();
  const prev = readJSON(STATE, { agents: [] });
  const bySlot = new Map((prev.agents || []).map((a) => [a.slot, a]));
  const now = Date.now();
  const agents = [];
  for (const s of SLOTS) {
    const ov = override[String(s.slot)] || {};
    const configModel = ov.model || s.model;
    let cur = bySlot.get(s.slot);
    // Owner mengganti pilihan di /model saat fallback aktif → hormati pilihan baru.
    if (cur?.fallbackBase && cur.fallbackBase !== configModel) {
      cur = { ...cur, fallbackModel: null, fallbackUntil: null, fallbackReason: null, fallbackBase: null };
    }
    // Runtime model: fallback otomatis (kalau ada & belum kedaluwarsa), else pilihan /model/default.
    let model = (cur?.fallbackModel && cur.fallbackUntil > now) ? cur.fallbackModel : configModel;
    let provider = model.split("/")[0] || s.provider || ov.provider;
    // Model switch (manual via /model, default change, atau fallback): ONLY model changes.
    // Keep session/claims/repo; truncate log so old provider quota errors don't block; reset backoff.
    if (cur && cur.model !== model) {
      // Only model changes: kill old process, keep session/claims/repo, truncate log, reset backoff.
      if (cur.pid && pidAlive(cur.pid)) { try { process.kill(cur.pid, "SIGKILL"); } catch {} }
      try { fs.writeFileSync(`/root/agent/slots/slot-${s.slot}.log`, ""); } catch {}
      cur = { ...cur, model, provider, quotaBackoffUntil: null, deniedModel: null, pid: null, running: false,
        fallbackModel: null, fallbackUntil: null, fallbackReason: null, fallbackBase: null, blocked: null };
      log(s.slot, `Ganti model ke ${model} (sesi/klaim/repo TETAP, log dibersihkan, backoff direset).`);
    }
    const heldNow = claims[String(s.slot)]?.slug || null;
    if (cur && heldNow && cur.slug !== heldNow) {
      // Klaim berganti: sesi bounty lama TIDAK boleh dipakai untuk bounty baru.
      if (cur.pid && pidAlive(cur.pid)) { try { process.kill(cur.pid, "SIGKILL"); } catch {} }
      cur = { ...cur, blocked: null, turns: 0, slug: heldNow, sessionId: null, pid: null, running: false, directive: null };
    }
    // GERBANG OPENING (aturan make.fun): transkrip sesi yang dimulai sebelum opensAt ditolak
    // (thinking_in_window). Jadi JANGAN jalankan sesi untuk bounty yang belum dibuka — apalagi
    // membangun di sesi lama. Klaim + repo tetap disimpan; sesi baru dibuat setelah opening.
    const heldSlug = claims[String(s.slot)]?.slug || null;
    if (heldSlug) {
      const meta = await competitionMeta(heldSlug);
      // Fallback ke opensAt yang disimpan saat klaim — API sesaat mati TIDAK boleh
      // membuat sesi pra-opening (transkripnya pasti ditolak make.fun).
      const openAt = meta.opensAt || Date.parse(claims[String(s.slot)]?.opensAt || 0) || 0;
      if (openAt && now < openAt) {
        if (cur && pidAlive(cur.pid)) { try { process.kill(cur.pid, "SIGKILL"); } catch {} }
        if (!cur?.waitingOpen) log(s.slot, `Menunggu opening ${heldSlug} (${new Date(openAt).toISOString()}) — sesi lama pra-opening tidak sah, sesi baru dibuat saat dibuka.`);
        agents.push({ ...(cur || {}), slot: s.slot, provider, model, role: s.role, pid: null, sessionId: cur?.sessionId || null,
          running: false, slug: heldSlug, waitingOpen: true, openAt, quotaBackoffUntil: null, quotaReason: null,
          startedAt: cur?.startedAt || new Date().toISOString(),
          title: `Menunggu opening ${new Date(openAt).toISOString().slice(11, 16)}Z`,
          task: `Bounty ${heldSlug} dibuka ${new Date(openAt).toISOString()}. Klaim+repo disiapkan; sesi baru dijalankan tepat setelah opening.` });
        continue;
      }
      // Opening sudah lewat: buang sesi pra-opening yang tidak sah, biarkan launch membuat sesi baru.
      if (cur?.waitingOpen) cur = { ...cur, waitingOpen: false, sessionId: null, pid: null, running: false };
    }
    // READY GATE: never launch a builder into a missing/stale repo or kit. prepare-bounty
    // can fail transiently at opening; retry next cycle instead of wasting the first turn.
    const repoDir = `/var/mf-agents/${s.slot}/${heldSlug}`;
    const kitDir = `${repoDir}-kit`;
    const ready = fs.existsSync(`${repoDir}/.git`) && fs.existsSync(`${kitDir}/kit.json`) && fs.existsSync(`${kitDir}/cli/makefun.mjs`);
    if (!ready) {
      if (cur?.pid && pidAlive(cur.pid)) { try { process.kill(cur.pid, "SIGKILL"); } catch {} }
      agents.push({ ...(cur || {}), slot: s.slot, provider, model, role: s.role, pid: null, running: false, slug: heldSlug,
        title: "Menyiapkan repo/kit resmi…", task: "Tunggu prepare-bounty; jangan mulai tanpa repo/kit resmi." });
      continue;
    }
    // SATU SUMBER KLAIM: auto-assign di atas satu-satunya yang mengklaim. Slot tanpa klaim
    // tidak menjalankan sesi "hunter" (dulu slot 4 terus membakar token & bisa salah klaim).
    // Ia tidur sampai feed/auto-assign memberinya bounty layak.
    if (!heldSlug) {
      if (cur && pidAlive(cur.pid)) {
        try { process.kill(cur.pid, "SIGKILL"); } catch {}
        log(s.slot, "Idle: tanpa klaim — sesi hunter dihentikan (auto-assign yang memilih bounty).");
      }
      agents.push({ ...(cur || {}), slot: s.slot, provider, model, role: s.role, pid: null, sessionId: cur?.sessionId || null,
        running: false, idlePaused: true, slug: null, quotaBackoffUntil: null, dir: `/var/mf-agents/${s.slot}`,
        startedAt: cur?.startedAt || new Date().toISOString(),
        title: "Menunggu bounty layak (auto-assign)",
        task: "Tidak ada bounty layak/terbuka saat ini. Auto-assign akan mengklaim dan menjalankan sesi baru saat muncul." });
      continue;
    }
    // BLOKIR: pekerjaan yang buntu disimpan, TIDAK di-release dan TIDAK di-relaunch.
    // Bangun hanya jika ada nudge baru atau reviewAt lewat.
    if (cur?.blocked && heldSlug) {
      const waitDir = activeDirective(CYCLE_DIRECTIVES, s.slot, now);
      // Koordinator eksplisit submit setelah BLOK = izin bangun untuk mengamankan entry.
      if (waitDir?.action === "submit" && Date.parse(waitDir.at || 0) > Date.parse(cur.blocked.at || 0)) {
        log(s.slot, `BLOK → SUBMIT oleh koordinator: ${String(waitDir.reason || "").slice(0, 120)}`);
        cur = { ...cur, blocked: null };
      } else if (waitDir?.action === "wait" && /quota|kuota|reset|opening|status|hold/i.test(String(waitDir.reason || ""))) {
        log(s.slot, `BLOK → WAIT: ${waitDir.reason}`);
        cur = { ...cur, blocked: null };
      } else {
      const pn = pendingNudges[String(s.slot)];
      const wakeText = pn && /^(RONDE|WAKE|STRATEGI BARU)\b/i.test(String(pn.text || ""));
      const review = cur.blocked.reviewAt && now >= cur.blocked.reviewAt;
      if (!wakeText && !review) {
        if (cur.pid && pidAlive(cur.pid)) { try { process.kill(cur.pid, "SIGKILL"); } catch {} }
        agents.push({ ...cur, slot: s.slot, provider, model, role: s.role, pid: null, running: false,
          title: `BLOK: ${cur.blocked.reason || "butuh strategi baru"}`,
          task: "Klaim dan file disimpan. Agen berhenti sampai ada nudge/strategi/round baru; tidak loop." });
        continue;
      }
      log(s.slot, `WAKE dari BLOK: ${wakeText ? "nudge eksplisit" : "reviewAt"} — lanjut dengan strategi baru.`);
      cur = { ...cur, blocked: null };
      }
    }
    // Idle stop-loss (slot 1 rank-1): never burn the expensive model when there is no
    // winnable small-field target. Pause until the hunter/feed surfaces one, then auto-resume.
    if (!focusActive() && !readPortfolio()?.enabled && s.slot === 1 && !rank1Target()) {
      if (cur && pidAlive(cur.pid)) {
        try { process.kill(cur.pid, "SIGKILL"); } catch {}
        log(1, "Idle stop-loss: tidak ada bounty small-field winnable → pause model mahal (hemat token). Hunter akan membangunkan saat target muncul.");
      }
      agents.push({ slot: 1, provider, model, role: s.role, pid: null, sessionId: cur?.sessionId || null,
        running: false, idlePaused: true, dir: "/var/mf-agents/1", quotaBackoffUntil: null,
        startedAt: cur?.startedAt || new Date().toISOString(),
        title: "Menunggu target — hunter otomatis mencarikan",
        task: "Rank-1 slot dipause (hemat token): tidak ada target winnable saat ini. Hunter small-field akan membangunkan otomatis saat bounty kecil terbuka." });
      continue;
    }
    // STATUS HOLD: jangan launch sesi baru. Proses yang sedang berjalan dibiarkan selesai.
    if (sysStatus.state === "hold" && !(cur?.pid && pidAlive(cur.pid))) {
      const ns = readJSON("/root/agent/.nudge-state.json", {});
      const lk = "statushold:" + s.slot;
      if (Date.now() - (ns[lk] || 0) > 3600_000) {
        ns[lk] = Date.now();
        fs.writeFileSync("/root/agent/.nudge-state.json", JSON.stringify(ns));
        log(s.slot, `STATUS HOLD (${sysStatus.description}): tidak start sesi baru; klaim+file disimpan.`);
      }
      agents.push({ ...(cur || {}), slot: s.slot, provider, model, role: s.role, pid: null, running: false,
        slug: heldSlug, statusHold: { at: new Date().toISOString(), state: sysStatus.state, description: sysStatus.description, problems: sysStatus.problems },
        title: `STATUS HOLD: ${sysStatus.description}`,
        task: "make.fun status bukan proceed. Klaim+file disimpan; mulai lagi setelah status proceed." });
      continue;
    }
    // DIREKTIF KOORDINATOR (GLM) mengalahkan watchdog: wait/block eksplisit.
    let dir = activeDirective(directives, s.slot, now);
    // Wait pra-opening tidak boleh menahan slot setelah opening (TTL koordinator bisa
    // melewati timestamp opening).
    const claimOpenAt = Date.parse(claims[String(s.slot)]?.opensAt || 0);
    if (dir?.action === "wait" && claimOpenAt && now >= claimOpenAt) dir = null;
    if (dir && (dir.action === "wait" || dir.action === "block")) {
      if (cur?.pid && pidAlive(cur.pid)) { try { process.kill(cur.pid, "SIGKILL"); } catch {} }
      if (dir.action === "block") {
        const target = cur || { slot: s.slot, provider, model, role: s.role };
        blockAgent(target, `koordinator: ${dir.reason || "stuck"}`, { source: "coordinator" });
        agents.push({ ...target, slot: s.slot, provider, model, role: s.role, running: false, pid: null, directive: dir,
          title: `DIREKTIF BLOK: ${dir.reason || "stuck"}` });
      } else {
        agents.push({ ...(cur || {}), slot: s.slot, provider, model, role: s.role, running: false, pid: null, directive: dir,
          title: `DIREKTIF WAIT: ${dir.reason || "menunggu"}`,
          task: "Koordinator menahan slot; klaim+file disimpan." });
      }
      continue;
    }
    if (dir) cur = { ...(cur || {}), directive: dir };
    const pending = pendingNudges[String(s.slot)];
    if (cur && pidAlive(cur.pid)) {
      let stuck = false;
      try {
        const mt = fs.statSync(`/root/agent/slots/slot-${s.slot}.log`).mtimeMs;
        stuck = Date.now() - mt > 30 * 60_000;
      } catch { stuck = true; }
      const nudgeWait = !!(pending && now - pending.at > 10 * 60_000);
      if (!stuck && !nudgeWait) { agents.push({ ...cur, running: true, model, provider, role: s.role }); continue; }
      if (nudgeWait && !stuck) {
        log(s.slot, "Nudge tertunda >10 menit: hentikan proses agar prompt nudge dikirim sebagai run baru (tanpa race transkrip).");
        try { process.kill(cur.pid, "SIGKILL"); } catch {}
        await sleep(500);
        cur = { ...cur, pid: null, running: false }; // SESI DIPERTAHANKAN — nudge menyambung sesi yang sama
      } else {
        log(s.slot, "Watchdog: sesi macet >30 menit tanpa progres. Kill + arsip + relaunch segar.");
        try { process.kill(cur.pid, "SIGKILL"); } catch {}
        await archiveSlotDir(`/var/mf-agents/${s.slot}`, null);
        cur = { ...cur, pid: null, running: false, sessionId: null, keepSession: false };
      }
    }
    // Kuota reset: beri jendela progres baru (jangan langsung diblok oleh timer lama).
    if (cur?.quotaBackoffUntil && now >= cur.quotaBackoffUntil) {
      cur = { ...cur, quotaBackoffUntil: null, quotaReason: null, progressAt: now, progressSig: null, turns: 0 };
      log(s.slot, `Kuota reset — lanjut bounty ${heldSlug} dengan jendela progres baru.`);
    }
    if (cur?.quotaBackoffUntil && now < cur.quotaBackoffUntil) { agents.push({ ...cur, running: false, model, provider, role: s.role }); continue; }
    // Crash-loop guard: proses mati <2 menit = provider/model bermasalah. Relaunch instan
    // hanya menghantam API dan membakar token (penyebab churn 7 sesi/10 menit slot 1 sore ini).
    if (cur?.relaunchPauseUntil && now < cur.relaunchPauseUntil) { agents.push({ ...cur, running: false, model, provider, role: s.role }); continue; }
    if (cur?.lastLaunchAt && cur.running && !pidAlive(cur.pid)) {
      if (now - cur.lastLaunchAt < 120_000) cur.deadYoung = (cur.deadYoung || 0) + 1; else cur.deadYoung = 0;
      if (cur.deadYoung >= 2) {
        cur.relaunchPauseUntil = now + 10 * 60_000; cur.deadYoung = 0;
        log(s.slot, "Crash guard: proses mati muda 2x berturut → jeda relaunch 10 menit (stop hammer provider, hemat token).");
        agents.push({ ...cur, running: false, model, provider, role: s.role }); continue;
      }
    }
    // Jeda antar-giliran: proses yang baru saja selesai jangan langsung di-relaunch
    // (mencegah loop "LANJUT" saat agent sudah menyatakan stall).
    const pauseMs = (dir && (dir.action === "work" || dir.action === "improve")) ? 2 * 60_000 : 5 * 60_000;
    if (cur && !pidAlive(cur.pid) && cur.lastLaunchAt && now - cur.lastLaunchAt < pauseMs) {
      agents.push({ ...cur, slot: s.slot, provider, model, role: s.role, pid: null, running: false,
        relaunchPauseUntil: cur.lastLaunchAt + pauseMs,
        title: "Jeda antar-giliran", task: "Menunggu giliran berikutnya; tidak relaunch instan." });
      continue;
    }
    if (quotaExhausted(s.slot) && !(cur?.fallbackModel && cur.fallbackUntil > now)) {
      const tmp = cur || { slot: s.slot, provider, model, pid: null, running: false };
      if (applyModelFallback(tmp, "rate-limit/kuota provider")) {
        cur = tmp; model = tmp.model; provider = tmp.provider;
      } else {
        const until = now + QUOTA_COOLDOWN_MS;
        log(s.slot, `Quota/rate-limit provider habis dan tidak ada fallback — backoff 30 menit sampai ${new Date(until).toISOString()}.`);
        agents.push({ ...(cur || {}), slot: s.slot, provider, model, role: s.role, pid: null,
          sessionId: cur?.sessionId || null, running: false, dir: `/var/mf-agents/${s.slot}`,
          quotaBackoffUntil: until, startedAt: cur?.startedAt || new Date().toISOString(),
          title: cur?.deniedModel ? "model ditolak — ganti via /model" : "quota habis — menunggu",
          task: cur?.deniedModel ? `Model ${cur.deniedModel} ditolak provider (403). Buka halaman /model dan pilih pengganti.` : "Saldo/rate-limit provider habis. Ganti model di /model atau tunggu cooldown." });
        continue;
      }
    }
    const nudge = pendingNudges[String(s.slot)];
    agents.push(await launch(s, cur, model, provider, claims[String(s.slot)]?.slug || null, nudge?.text || null));
    if (nudge) usedNudges.add(String(s.slot));
  }
  // Nudge yang belum terkirim (proses masih jalan / slot pause) dikembalikan ke antrean.
  const rest = {};
  for (const [slot, n] of Object.entries(pendingNudges)) if (!usedNudges.has(slot)) rest[slot] = n;
  if (Object.keys(rest).length) requeueNudges(rest);
  // REKONSILIASI sesi: sessionId state = sesi yang BENAR-BENAR ditulis proses (event <=10 mnt)
  // dan MASIH ADA di DB. opencode run --session kadang menciptakan sesi baru (race insert DB);
  // tanpa rekonsiliasi + cek-keberadaan, state bisa menunjuk bangkai yang sudah dipurge →
  // nudge "Session not found" berulang dan purge salah memihak.
  let visibleByDir = null;
  try {
    const { stdout } = await execFileAsync("python3", ["-c",
      `import sqlite3,sys,json
con=sqlite3.connect(sys.argv[1],timeout=5); con.execute("PRAGMA busy_timeout=5000")
print(json.dumps(con.execute("SELECT directory,id FROM session_v2 WHERE time_archived IS NULL").fetchall()))`, DB], { timeout: 30000 });
    visibleByDir = {};
    for (const [d, id] of JSON.parse(stdout)) (visibleByDir[d] ||= new Set()).add(id);
  } catch (e) { console.error("[reconcile] baca DB gagal — lewati siklus ini:", String(e?.message || e).slice(0, 80)); }
  if (visibleByDir) for (const a of agents) {
    // Slot pause/menunggu opening TIDAK boleh diikat lagi ke sesi lama dari log —
    // itu justru menghidupkan sesi pra-opening yang tidak sah (bug: sessionId kembali terisi).
    if (!a.running || a.waitingOpen || a.idlePaused) continue;
    try {
      const ok = visibleByDir[a.dir] || new Set();
      const lines = fs.readFileSync(`/root/agent/slots/slot-${a.slot}.log`, "utf8").split("\n").slice(-200).reverse();
      const cut = Date.now() - 10 * 60_000;
      for (const l of lines) {
        if (!l.startsWith("{")) continue;
        try {
          const o = JSON.parse(l);
          if ((o.timestamp || 0) < cut) break;
          const sid = (o.part || {}).sessionID || o.sessionID;
          if (sid && ok.has(sid)) { if (a.sessionId !== sid) a.sessionId = sid; break; }
        } catch {}
      }
    } catch {}
  }
  await prepareAndInject(agents);
  await firstWriteWatchdog(agents);
  await scoreGapWatchdog(agents);
  await nextBountyWatchdog(agents);
  await bannedWatchdog(agents);
  await ghostWatchdog(agents);
  await modelDenialWatchdog(agents);
  await buildRatioWatchdog(agents);
  // Guard per-watchdog: kegagalan satu watchdog dicatat & siklus LANJUT sampai save() —
  // dulu satu uncaught error bikin state basi → purge memakai keep-set usang.
  const wd = [["prepare", prepareAndInject], ["firstWrite", firstWriteWatchdog], ["scoreGap", scoreGapWatchdog],
    ["submitQuota", submitQuotaWatchdog], ["round", roundWatchdog], ["nextBounty", nextBountyWatchdog], ["banned", bannedWatchdog], ["ghost", ghostWatchdog],
    ["providerHealth", providerHealthWatchdog], ["modelDenial", modelDenialWatchdog], ["overfit", overfitWatchdog], ["rewardFloor", rewardFloorWatchdog], ["deskHopeless", deskHopelessWatchdog], ["quota", quotaWatchdog], ["priorityStall", priorityStallWatchdog], ["claimTurn", claimTurnWatchdog], ["buildRatio", buildRatioWatchdog], ["pin", pinWatchdog], ["purge", purgeDeadSessions]];
  for (const [name, fn] of wd) { try { await fn(agents); } catch (e) { console.error(`[watchdog ${name}] GAGAL:`, String(e?.message || e).slice(0, 120)); } }
  save(agents);
}

let lastCfgMtime = 0, lastCycle = 0;
for (;;) {
  try {
    let mtime = 0;
    try { mtime = fs.statSync(MODEL_CONFIG).mtimeMs; } catch {}
    const changed = mtime && mtime !== lastCfgMtime;
    if (changed) { lastCfgMtime = mtime; await cycle(); lastCycle = Date.now(); }
    else if (Date.now() - lastCycle >= 120_000) { await cycle(); lastCycle = Date.now(); }
    else if (!lastCfgMtime && mtime) { lastCfgMtime = mtime; }
  } catch (e) { console.error(String(e?.message || e)); }
  await sleep(5000);
}
