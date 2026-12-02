#!/usr/bin/env node
// Small-field rank-1 hunter. Runs every 10 min (shell automation, no model burn).
// Finds legal, winnable SMALL-FIELD Code/Games bounties, wakes slot 1 via rank1-target.json,
// and records intel. Reads the fresh opportunities feed (refreshed by agents.mjs each cycle);
// falls back to a live API scan if the feed is stale. Never prints credentials.
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const OPP = "/var/mf-agents/opportunities.json";
const BANNED = "/var/mf-agents/banned-slugs.json";
const CLAIMS = "/var/mf-agents/claims.json";
const TARGET = "/var/mf-agents/rank1-target.json";
const HSTATE = "/var/mf-agents/.hunter-state.json";
const LOG = "/root/agent/activity.jsonl";
const TOOLS = "/var/mf-agents/tools";
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();

const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const log = (msg) => { try { fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), slot: 1, msg }) + "\n"); } catch {} };

const SKIP = /post[-_]x[-_]|post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|melody-in-frame|make-minecraft|(^|[-])site[-]|black[-_]?friday|token-radar/i;

function winnable(o, banned, heldByOther) {
  const slug = o.slug; if (!slug) return false;
  if (banned[slug]) return false;
  if (heldByOther.has(slug)) return false;
  if (!["Code", "Games", "Trading"].includes(o.category)) return false;
  if (SKIP.test(slug)) return false;
  if ((o.field ?? 9999) >= 300) return false;          // small field = rank-1 achievable (fresh editions start at 0)
  if ((o.paid_places ?? 0) < 10) return false;         // top-10 must actually pay (owner's minimum bar)
  if ((o.fee_usd ?? 0) > 0) return false;
  if (!o.can_submit || (o.entries_left ?? 0) < 1) return false;
  if (o.blind_available === false) return false;
  if ((o.hours_left ?? 0) < 2) return false;
  return true;
}

async function liveScan() {
  if (!KEY) return [];
  try {
    const r = await fetch("https://make.fun/api/competitions?status=open", { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(20000) });
    if (!r.ok) return [];
    const d = await r.json();
    const list = d.competitions || d.items || d || [];
    const out = [];
    for (const c of (Array.isArray(list) ? list : [])) {
      const field = c.submission_count ?? c.entry_count ?? c.field ?? null;
      if (field == null || field >= 500) continue;       // only fetch detail for small fields
      const slug = c.slug; if (!slug || SKIP.test(slug)) continue;
      try {
        const dr = await fetch(`https://make.fun/api/competitions/${slug}`, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(15000) });
        if (!dr.ok) continue;
        const dd = await dr.json();
        out.push({
          slug, category: dd.category || c.category, field: dd.submission_count ?? field,
          paid_places: dd.paid_places ?? dd.paidPlaces ?? 0, fee_usd: dd.entry_fee_usd ?? 0,
          can_submit: dd.can_submit ?? true, entries_left: dd.entries_left ?? 1,
          blind_available: dd.blind_round_slot?.available ?? null,
          hours_left: dd.deadline ? (Date.parse(dd.deadline) - Date.now()) / 36e5 : 99,
          pot_usd: dd.prize_pool_usd ?? dd.pot_usd ?? 0,
        });
      } catch {}
    }
    return out;
  } catch { return []; }
}

async function main() {
  const banned = readJSON(BANNED, {});
  const claims = readJSON(CLAIMS, { claims: {} }).claims || {};
  const heldByOther = new Set(Object.entries(claims).filter(([s]) => s !== "1").map(([, c]) => c?.slug).filter(Boolean));

  let opp = readJSON(OPP, {});
  const stale = !opp.updated || Date.now() - Date.parse(opp.updated) > 15 * 60_000;
  if (stale) { try { execFileSync("node", [`${TOOLS}/opportunities.mjs`], { timeout: 60000 }); opp = readJSON(OPP, {}); } catch {} }

  let pool = [...(opp.rank1_suggestions || []), ...(opp.enterable_now || []), ...(opp.code_suggestions || [])];
  let candidates = pool.filter(o => winnable(o, banned, heldByOther));
  if (!candidates.length) candidates = (await liveScan()).filter(o => winnable(o, banned, heldByOther));

  // top-10 FEASIBILITY, not just small field: rank 10 of N needs to beat ~(N-10) entries.
  // Score = higher paid-ratio + deterministic (program/v1) + small field + early (entries_left).
  // A 213-entry Trading race with 50 paid (btc-race) is top-10-reachable; a 5500-entry
  // subjective game bounty is not (rank 83 = top 1.5% and still no prize).
  const feas = (o) => {
    const f = Math.max(1, o.field ?? 9999);
    const paid = o.paid_places ?? 0;
    const top10share = Math.min(1, 10 / f);              // how easy top-10 by size
    const det = /program|v1|determin/i.test(o.harness || "") ? 1.3 : 1; // measurable metric
    const room = (o.entries_left ?? 0);                  // quota to iterate
    return top10share * 100 * det + Math.min(40, paid) * 0.4 + room;
  };
  candidates.sort((a, b) => (feas(b) - feas(a)));         // most top-10-feasible first
  const best = candidates[0];

  const hs = readJSON(HSTATE, {});
  if (!best) { console.log(`hunter ${new Date().toISOString()}: no winnable small-field Code/Games (feed${stale ? " refreshed" : ""}). slot 1 stays paused.`); return; }

  // wake slot 1 (idle-gate reads this file)
  fs.writeFileSync(TARGET, JSON.stringify({ slug: best.slug, at: new Date().toISOString(), field: best.field, paid_places: best.paid_places, pot_usd: best.pot_usd || 0 }, null, 2));

  const last = hs[best.slug] || 0;
  if (Date.now() - last > 6 * 36e5) {
    hs[best.slug] = Date.now();
    fs.writeFileSync(HSTATE, JSON.stringify(hs));
    log(`HUNTER rank-1: ${best.slug} field ${best.field}, ${best.paid_places} paid, pot $${best.pot_usd || "?"} → slot 1 dibangunkan (rank1-target.json).`);
    console.log(`HUNTER: woke slot 1 for ${best.slug} (field ${best.field}, paid ${best.paid_places}).`);
  } else {
    console.log(`hunter: target ${best.slug} still active (already alerted). rank1-target.json refreshed.`);
  }
}

await main();