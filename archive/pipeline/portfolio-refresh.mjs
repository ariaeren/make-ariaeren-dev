#!/usr/bin/env node
// Daily-money portfolio refresher. Deterministic, no LLM, no token cost.
// Keeps live/paid work until its deadline, then fills empty slots with the highest
// expected-value fee-0 bounty. Writes portfolio.json; claims are made atomically.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const MF = "/var/mf-agents";
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const now = Date.now();
const log = (msg) => { try { fs.appendFileSync("/root/agent/activity.jsonl", JSON.stringify({ t: new Date().toISOString(), slot: 0, msg }) + "\n"); } catch {} };
const EXCLUDE = /post[-_]x|post-it-on-x|x-repost|repost|doppio|tweet|boost[-_]x|bounty-entrants|bounty-contributed|make[-_]?minecraft|gta6-01|recording|(^|[-])site[-]/i;

async function api(path) {
  try {
    const r = await fetch("https://make.fun" + path, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(20000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
async function openBounties() {
  let cursor = null, all = [];
  for (let i = 0; i < 6; i++) {
    const j = await api("/api/competitions?status=open&limit=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : ""));
    if (!j) break;
    all.push(...(j.items || []));
    cursor = j.next_cursor;
    if (!cursor) break;
  }
  return all.map(c => ({
    slug: c.slug, title: c.title, deadline: c.deadline,
    paid: Number(c.paidPlaces ?? c.paid_places ?? 0),
    field: Number(c.submissionCount ?? c.submission_count ?? 0),
    pot: Number(c.potUsd ?? c.pot_usd ?? 0),
    cat: c.category || "",
    fee: Number(c.entryFeeUsd ?? c.entry_fee_usd ?? 0),
    opensAt: c.opensAt || c.opens_at || null,
    status: c.status,
  })).filter(c => c.slug && c.deadline && Date.parse(c.deadline) > now);
}
function estField(c) {
  if (c.field > 0) return Math.max(c.field, 50);
  if (c.cat === "Games") return 1500;
  if (c.cat === "Code") return 2500;
  if (c.cat === "Trading") return 1000;
  return 500;
}
function ev(c) {
  if (c.fee > 0) return -1;
  if (c.pot < 50) return -1;
  if (c.paid < 10) return -1;
  if (c.field >= 8000) return -1;
  // No proven trading edge yet (stocks 5.0M vs 99.1M). Exclude Trading until a real
  // positive rank/backtest exists; do not burn another slot on it.
  if (c.cat === "Trading") return -1;
  // Top-10-only on a large field is a lottery, not daily money.
  if (c.paid < 20 && c.field > 1000) return -1;
  if (EXCLUDE.test(c.slug)) return -1;
  if (c.status && c.status !== "open") return -1;
  // Capability floor: never re-enter a board where our best local score is far below
  // the field top. Stocks 5.0M vs 99.1M was exactly this trap.
  const sg = read(`${MF}/scoregap.json`, { bounties: {} }).bounties?.[c.slug];
  if (sg) {
    const local = Number(sg.best_local ?? sg.local_score);
    const top = Number(sg.top_score ?? sg.top1);
    if (Number.isFinite(local) && Number.isFinite(top) && top > 0 && local < top * 0.5) return -1;
  }
  const field = estField(c);
  const hours = Math.max((Date.parse(c.deadline) - now) / 3_600_000, 0.5);
  let s = (c.pot * Math.min(c.paid, field) / field) / Math.sqrt(hours);
  if (c.cat === "Games") s *= 1.6;
  if (c.cat === "Code") s *= 0.8;
  if (c.cat === "Trading") s *= 0.3; // no proven trading edge yet
  if (c.field === 0) s *= 1.3;
  return s;
}
function rankRow(slug) {
  const rm = read(`/var/mf-agents/rank-monitor.json`, { bounties: [] });
  return (rm.bounties || []).find(b => b.slug === slug) || null;
}
function release(slot) {
  try {
    execFileSync("node", [`${MF}/tools/claim.mjs`, "release", String(slot)], {
      stdio: "ignore",
      env: { ...process.env, MF_OWNER_OVERRIDE: "1", MF_PORTFOLIO_RELEASE: "1" },
      timeout: 20000,
    });
  } catch {}
}
function claim(slot, slug, opensAt) {
  const prep = opensAt && Date.parse(opensAt) > now;
  try {
    execFileSync("node", [`${MF}/tools/claim.mjs`, "claim", String(slot), slug, "owner"], {
      stdio: "ignore",
      env: { ...process.env, MF_PRIORITY_CLAIM: "1", MF_OWNER_OVERRIDE: "1", ...(prep ? { MF_PREOPEN_PREP: "1" } : {}) },
      timeout: 30000,
    });
    return true;
  } catch { return false; }
}

const pf = read(`${MF}/portfolio.json`, null);
if (!pf?.enabled) { log("portfolio-refresh: disabled"); process.exit(0); }
if (read("/root/agent/agents-paused.json", {}).paused) { log("portfolio-refresh: owner paused — no claim/release"); process.exit(0); }
const claims = read(`${MF}/claims.json`, { claims: {} }).claims || {};
const rows = await openBounties();
const bySlug = new Map(rows.map(c => [c.slug, c]));
const assignments = { ...(pf.assignments || {}) };
const used = new Set();

// 1) Validate current assignments. Keep live ones until their own deadline.
for (const slot of ["1", "2", "3", "4"]) {
  // Slot 2 is the micro-cashflow lane until the last micro deadline (16:50Z).
  // micro-launch.mjs owns it; this refresher must not fight it with a normal EV target.
  if (slot === "2" && Date.now() < Date.parse("2026-12-02T17:00:00.000Z")) continue;
  const a = assignments[slot];
  if (!a?.slug) continue;
  const c = bySlug.get(a.slug);
  const deadline = c?.deadline || a.until;
  const alive = c && (!deadline || Date.parse(deadline) > now + 60_000);
  const beforeDeadline = deadline && Date.parse(deadline) > now + 60_000;
  const rr = rankRow(a.slug);
  const paidLive = !!(rr && rr.paidPlaces && rr.rank != null && rr.rank <= rr.paidPlaces);
  // A live paid position is protected only until its deadline; after that the entry is fixed.
  if (alive || (a.lane === "defend" && paidLive && beforeDeadline)) { used.add(a.slug); continue; }
  // Bounty ended: release the owner claim, then clear the slot for the next target.
  release(slot);
  log(`portfolio: ${slot} ${a.slug} selesai (deadline) — claim dilepas, slot diisi ulang.`);
  assignments[slot] = { slug: null, lane: a.lane === "defend" ? "daily_game" : a.lane, until: null };
}

// 2) Fill empty slots by EV. Slot 3 is opportunistic and may stay idle.
const candidates = rows.map(c => ({ c, score: ev(c) }))
  .filter(x => x.score > 0 && !used.has(x.c.slug))
  .sort((a, b) => b.score - a.score);
for (const slot of ["1", "2", "3", "4"]) {
  if (slot === "2" && Date.now() < Date.parse("2026-12-02T17:00:00.000Z")) continue;
  if (assignments[slot]?.slug) continue;
  const pick = candidates.find(x => !used.has(x.c.slug));
  if (!pick) {
    assignments[slot] = { slug: null, lane: assignments[slot]?.lane || (slot === "3" ? "opportunistic" : "daily_game"), until: null };
    continue;
  }
  const c = pick.c;
  const lane = c.cat === "Games" ? "daily_game" : (slot === "3" ? "opportunistic" : "upside");
  const old = claims[String(slot)]?.slug;
  if (old && old !== c.slug) release(slot);
  // Persist the assignment BEFORE claiming so claim.mjs sees it as operator-sanctioned.
  assignments[slot] = { slug: c.slug, lane, until: c.deadline };
  pf.assignments = assignments;
  fs.writeFileSync(`${MF}/portfolio.json`, JSON.stringify(pf, null, 2));
  const ok = claim(slot, c.slug, c.opensAt);
  used.add(c.slug);
  log(`portfolio: ${slot} → ${c.slug} lane=${lane} EV=${pick.score.toFixed(3)} field=${c.field} paid=${c.paid} pot=$${c.pot}${ok ? "" : " (claim ditunda/retry)"}`);
}

pf.assignments = assignments;
pf.updated = new Date().toISOString();
fs.writeFileSync(`${MF}/portfolio.json`, JSON.stringify(pf, null, 2));
console.log(JSON.stringify({ at: pf.updated, assignments }));