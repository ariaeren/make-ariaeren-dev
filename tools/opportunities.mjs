#!/usr/bin/env node
// Enterability-aware opportunity feed. Public scan + OWNER quota/blind-round enrichment.
// Writes /var/mf-agents/opportunities.json with enterable_now / continuous / round_schedule.
// Runs as infra (root). Agents read it; autonomy preserved.
import fs from "node:fs";

const OUT = "/var/mf-agents/opportunities.json";
const BANNED_FILE = "/var/mf-agents/banned-slugs.json";
const API = "https://make.fun";
const MIN_REWARD = (() => { try { return Number(JSON.parse(fs.readFileSync("/var/mf-agents/policy.json","utf8")).min_reward_usd ?? 100); } catch { return 100; } })();
const CRED = "/root/.makefun/credentials";
const KEY = (() => { try { return JSON.parse(fs.readFileSync(CRED, "utf8")).keys[API].key; } catch { return null; } })();

// Patterns known to be unsuitable for this autonomous harness (site bounties requiring real transcripts/screenshots).
const STATIC_BANNED_PATTERNS = [
  /(^|[-])site[-]/,
  /black[-_]?friday[-_]?deal[-_]?finder/i,
  /national[-_]?statistics[-_]?site/i,
  /household[-_]?budget[-_]?site/i,
  /boost[-_]?x[-_]?daily/i,          // external-act (post ke X)
  /post[-_]x[-_]/i,                  // external-act (post ke X)
  /make-a-doppio-poster-post-it-on-x/i,
  /bounty-entrants-daily/i,          // butuh rekrut manusia
  /bounty-contributed-daily/i,       // butuh kontribusi manusia
  /make[-_]?minecraft/i,             // lane manusia (game + recording)
  /recording/i,                      // deliverable rekaman = lane manusia
  /gta6-01/i,                        // lane rekaman/ gameplay manusia
];
function isStaticBanned(slug) {
  if (!slug) return false;
  return STATIC_BANNED_PATTERNS.some(p => p.test(slug));
}

function loadBanned() {
  try { return JSON.parse(fs.readFileSync(BANNED_FILE, "utf8")); } catch { return {}; }
}
function saveBanned(b) { fs.writeFileSync(BANNED_FILE, JSON.stringify(b, null, 2)); }

async function jget(p, auth = false) {
  const h = { Accept: "application/json", "User-Agent": "mf-opportunities/2.0" };
  if (auth && KEY) h["x-api-key"] = KEY;
  // Retry singkat: make.fun kadang menutup koneksi sesaat. Satu kegagalan jaringan
  // TIDAK boleh menjatuhkan seluruh feed (dulu memicu baris error "fetch failed").
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(API + p, { headers: h, signal: AbortSignal.timeout(20000) });
      if (!r.ok) return null;
      return await r.json();
    } catch {
      if (i < 2) await new Promise(res => setTimeout(res, 700 * (i + 1)));
    }
  }
  return null;
}

function score(c) {
  const field = Number(c.submissionCount ?? 0);
  const pot = Number(c.rewardAmount ?? 0);
  const hoursLeft = (Date.parse(c.deadline) - Date.now()) / 36e5;
  const cat = String(c.category || "").toLowerCase();
  let s = 0;
  s += field > 0 ? Math.max(0, 40 - Math.log10(field) * 10) : 20;
  s += pot > 0 ? 10 : 0;
  s += (c.entryFeeUsd == null || Number(c.entryFeeUsd) === 0) ? 8 : -50;
  if (hoursLeft > 2 && hoursLeft < 72) s += 12; else if (hoursLeft <= 2) s -= 20; else s -= 5;
  if (["code", "growth", "writing"].includes(cat)) s += 10;
  if (["games", "site", "dashboard"].includes(cat)) s += 4;
  if (/program|code|judge|replay/.test(String(c.harnessKind || ""))) s += 6;
  return Math.round(s * 10) / 10;
}

async function main() {
  const items = [];
  let cursor = "";
  for (let p = 0; p < 6 && items.length < 120; p++) {
    const d = await jget("/api/competitions?status=open&limit=50" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
    const arr = d?.items || [];
    items.push(...arr);
    cursor = d?.next_cursor || "";
    if (!cursor || !arr.length) break;
  }
  // Dynamic ban: slugs with >=2 failed entries in last 24h and no finished/scored are wasting quota.
  // Slug prioritas operator (priority-slugs.json) TIDAK boleh diban otomatis.
  const prioritySlugs = new Set((JSON.parse(fs.readFileSync("/var/mf-agents/priority-slugs.json", "utf8") || "[]") || []).map(x => x?.slug).filter(Boolean));
  try {
    const me = await jget("/api/me", true);
    const banned = loadBanned();
    const bySlug = {};
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const e of (me?.entries || [])) {
      const t = Date.parse(e.created_at || 0);
      if (!t || t < cutoff) continue;
      const s = typeof e.competition === "string" ? e.competition : e.competition?.slug;
      if (!s) continue;
      bySlug[s] = bySlug[s] || { failed: 0, finished: 0 };
      const st = String(e.status || "").toLowerCase();
      if (st === "failed") bySlug[s].failed++;
      else if (["finished", "scored", "placed"].includes(st)) bySlug[s].finished++;
    }
    for (const [s, c] of Object.entries(bySlug)) {
      if (c.failed >= 3 && c.finished === 0 && !prioritySlugs.has(s)) {
        banned[s] = { reason: "repeated failures (>=3 failed, no finished in 24h)", updated: new Date().toISOString() };
      }
    }
    saveBanned(banned);
  } catch (e) { console.error("dynamic ban update failed", e?.message || e); }

  const bannedMap = loadBanned();

  let rows = items.filter(c => c.status === "open").map(c => ({
    slug: c.slug, title: c.title, category: c.category, harness: c.harnessKind || null,
    pot_usd: Number(c.rewardAmount ?? 0), field: Number(c.submissionCount ?? 0),
    deadline: c.deadline, hours_left: Math.round(((Date.parse(c.deadline) - Date.now()) / 36e5) * 10) / 10,
    fee_usd: c.entryFeeUsd == null ? 0 : Number(c.entryFeeUsd),
    winnability: score(c),
    paid_places: Number(c.paidPlaces ?? 0),
    prize_per_place: Number(c.paidPlaces) > 0 ? Math.round(Number(c.rewardAmount ?? 0) / Number(c.paidPlaces) * 100) / 100 : 0,
  })).filter(r => r.hours_left > 1 && r.fee_usd === 0 && r.pot_usd >= MIN_REWARD)
    .sort((a, b) => b.winnability - a.winnability);

  // DESK rows: hit leaderboard BEFORE top-slice so they are eligible on valid entries,
  // not the misleading submission count.
  for (const r of rows) {
    if (!/desk\/v1/i.test(String(r.harness || ""))) continue;
    try {
      const lb = await jget(`/api/competitions/${encodeURIComponent(r.slug)}/leaderboard`, true);
      const ranked = (lb?.entries || []).filter(e => e.rank != null).length;
      if (ranked > 0) { r.valid_field = ranked; r.effective_field = ranked; }
    } catch {}
  }
  // Enrich top candidates with OWNER quota + blind round (auth). Limit requests.
  const topBase = rows.slice(0, 30);
  const deskRows = rows.filter(r => /desk\/v1/i.test(String(r.harness || "")));
  const top = [...topBase, ...deskRows.filter(r => !topBase.some(x => x.slug === r.slug))];
  for (const r of top) {
    const q = await jget(`/api/competitions/${encodeURIComponent(r.slug)}/quota`, true);
    const rounds = await jget(`/api/competitions/${encodeURIComponent(r.slug)}/rounds`, true);
    const blind = q?.blind_round_slot ?? null;
    // Fee sebenarnya ADA DI /quota (entry_fee), bukan di list kompetisi. Tanpa ini,
    // bounty berbayar (mis. pirate $1) lolos filter dan dibuang agen setelah build.
    const fee = q?.entry_fee?.amount_usd;
    if (fee != null) r.fee_usd = Number(fee);
    r.fee_due = q?.entry_fee?.due ?? null;
    r.fee_paid = q?.entry_fee?.paid ?? null;
    r.can_submit = q?.can_submit ?? null;
    r.entries_left = q?.entries_left ?? q?.day?.left ?? null;
    r.blind_available = blind ? blind.available : null; // null = no blind rounds (continuous)
    r.blind_next_at = rounds?.blind_rounds?.next_at || blind?.interval_ends_at || null;
    r.continuous = rounds?.blind_rounds == null && blind == null;
    r.enterable_now = r.can_submit === true && r.blind_available !== false && (r.entries_left == null || r.entries_left > 0);
    // DESK/v1: field = jumlah submission, bukan jumlah entry valid. Pakai ranked count;
    // leaf/unit desk bisa punya 5.800 submission tetapi hanya 39 entry valid dan 50 hadiah.
    if (/desk\/v1/i.test(String(r.harness || ""))) {
      try {
        const lb = await jget(`/api/competitions/${encodeURIComponent(r.slug)}/leaderboard`, true);
        const ranked = (lb?.entries || []).filter(e => e.rank != null).length;
        if (ranked > 0) { r.valid_field = ranked; r.effective_field = ranked; }
      } catch {}
    }
    // For Code bounties, detect metric kind: rank-1 needs a DETERMINISTIC local metric, not judge win-rate.
    if (r.category === "Code") {
      const det = await jget(`/api/competitions/${encodeURIComponent(r.slug)}`);
      const sc = det?.scoreColumn || det?.score_column || null;
      r.score_key = sc?.key || null;
      r.score_source = sc?.source || null;
      r.deterministic = !/judge|win_rate/i.test(String(r.score_key || "") + " " + String(r.score_source || ""));
    }
  }

  // Setelah fee nyata diketahui, bounty berbayar yang belum dibayar BUKAN enterable.
  for (const r of top) if ((r.fee_usd || 0) > 0) r.enterable_now = false;
  // Filter lane manusia di SUMBER: enterable_now/opportunities tidak boleh menampilkan
  // X-post, recording, Minecraft, site transcript, dsb.
  const enterable = top.filter(r => r.enterable_now && !isStaticBanned(r.slug) && !bannedMap[r.slug]);
  const roundSchedule = top.filter(r => !isStaticBanned(r.slug) && r.blind_available === false && r.blind_next_at)
    .map(r => ({ slug: r.slug, title: r.title, pot_usd: r.pot_usd, next_at: r.blind_next_at, category: r.category }))
    .sort((a, b) => Date.parse(a.next_at) - Date.parse(b.next_at));

  // Exclude proof desks / external-tool / external-act bounties this harness cannot build alone.
  const bannedSet = new Set(Object.keys(bannedMap));
  const isBanned = (r) => bannedSet.has(r.slug) || isStaticBanned(r.slug);
  const buildable = (r) =>
    !isBanned(r) &&
    !/desk-pvsnp|lean|proof-desk/i.test(r.slug) &&
    !/post-it-on-x|x-reposts|repost|tweet|act-v1/i.test(r.slug) &&
    !/act\/v1/i.test(String(r.harness || "")) &&
    // Tujuan owner: top 10 dan hadiah nyata. Jangan pernah sarankan medan >=1000
    // atau bounty yang hanya membayar <10 tempat (top-10 tidak dapat apa-apa).
    ((r.effective_field ?? r.field) ?? 0) < 1000 &&
    (r.pot_usd ?? 0) >= MIN_REWARD &&
    !((r.paid_places ?? 0) > 0 && (r.paid_places ?? 0) < 10);
  // daily (slot 2): Growth/Writing, SMALL-FIELD first (winnable).
  const daily = enterable.filter(r => ["Growth", "Writing"].includes(r.category) && buildable(r))
    .sort((a, b) => a.field - b.field || b.pot_usd - a.pot_usd).slice(0, 12);
  // daily code (slot 3): Code/Games/Trading, SMALL-FIELD first (rank 1 achievable).
  const codeDaily = enterable.filter(r => ["Code", "Games", "Trading"].includes(r.category) && buildable(r))
    .sort((a, b) => a.field - b.field || b.pot_usd - a.pot_usd).slice(0, 10);
  // rank-1 (slot 1): SMALL-FIELD bounties where rank 1 is ACHIEVABLE.
  // Heavily penalize large fields. Field <500 = realistic rank 1. Field >1000 = hopeless.
  const rank1 = enterable.filter(r => ["Code", "Games", "Trading"].includes(r.category) && buildable(r))
    .sort((a, b) => {
      // Near deadline + small field + many paid places = daily income
      const ua = (a.hours_left < 24 ? 0 : a.hours_left < 48 ? 1 : 2);
      const ub = (b.hours_left < 24 ? 0 : b.hours_left < 48 ? 1 : 2);
      const fa = a.field < 500 ? 0 : a.field < 2000 ? 1 : 2;
      const fb = b.field < 500 ? 0 : b.field < 2000 ? 1 : 2;
      return ua - ub || fa - fb || (b.paid_places || 0) - (a.paid_places || 0) || b.pot_usd - a.pot_usd;
    }).slice(0, 8);

  if (!rows.length) { console.log("opportunities: API tidak merespons — feed lama dipertahankan (tanpa error)."); return; }
  const out = {
    updated: new Date().toISOString(),
    auth: !!KEY,
    count: rows.length,
    enterable_now: enterable.slice(0, 25),
    daily_suggestions: daily,
    code_suggestions: codeDaily,
    rank1_suggestions: rank1,
    round_schedule: roundSchedule.slice(0, 15),
    opportunities: top.filter(r => !isStaticBanned(r.slug)),
  };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`opportunities: ${rows.length} open, ${enterable.length} enterable_now, ${daily.length} daily, ${rank1.length} rank1, ${roundSchedule.length} scheduled rounds`);
}
main().catch(e => { console.error(String(e.message || e)); process.exit(1); });
