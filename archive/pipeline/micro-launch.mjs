#!/usr/bin/env node
// Micro cashflow: once the submit wallet is funded, place the idle racing slot on the
// best field<=paid, fee<=$0.50 text bounty. No model calls; the orchestrator launches the
// builder and submit.sh pays the entry fee.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const MF = "/var/mf-agents";
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const log = (m) => { try { fs.appendFileSync("/root/agent/activity.jsonl", JSON.stringify({ t: new Date().toISOString(), slot: 0, msg: m }) + "\n"); } catch {} };
if (read("/root/agent/agents-paused.json", {}).paused) process.exit(0);
const W = "ABeBZ4PZ96tAVVFwaSrLfmJxAr6j4RjD1Vy88pXbwbM9";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
async function rpc(method, params) {
  const r = await fetch("https://api.mainnet-beta.solana.com", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15000) });
  return (await r.json())?.result;
}
const bal = await rpc("getBalance", [W]);
const tok = await rpc("getTokenAccountsByOwner", [W, { mint: USDC }, { encoding: "jsonParsed" }]);
const sol = Number(bal?.value || 0) / 1e9;
const usdc = (tok?.value || []).reduce((s, x) => s + Number(x.account?.data?.parsed?.info?.tokenAmount?.uiAmount || 0), 0);
const st = read(`${MF}/micro-launch.json`, {});
const pf = read(`${MF}/portfolio.json`, null);
if (!pf?.enabled) process.exit(0);
const a2 = pf.assignments?.["2"];
const key = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
const get = async (p) => { try { const r = await fetch("https://make.fun" + p, { headers: { Accept: "application/json", "x-api-key": key }, signal: AbortSignal.timeout(20000) }); return r.ok ? await r.json() : null; } catch { return null; } };
let cursor = null, all = [];
for (let i = 0; i < 4; i++) { const j = await get("/api/competitions?status=open&limit=100" + (cursor ? "&cursor=" + encodeURIComponent(cursor) : "")); if (!j) break; all.push(...(j.items || [])); cursor = j.next_cursor; if (!cursor) break; }
const now = Date.now();
const EX = /post[-_]x|repost|tweet|boost[-_]x|bounty-entrants|bounty-contributed|recording|site[-]/i;
const cand = all.map(c => ({ slug: c.slug, title: c.title, deadline: c.deadline, paid: Number(c.paidPlaces ?? c.paid_places), field: Number(c.submissionCount ?? c.submission_count), pot: Number(c.potUsd ?? c.pot_usd), fee: Number(c.entryFeeUsd ?? c.entry_fee_usd ?? 0), cat: c.category, opensAt: c.opensAt || c.opens_at || null }))
  .filter(c => c.deadline && Date.parse(c.deadline) > now + 20 * 60_000 && c.field <= c.paid && c.paid >= 3 && c.pot >= 1 && c.fee > 0 && c.fee <= 0.5 && !EX.test(c.slug) && /growth|writing/i.test(c.cat || ""))
  // Rank-1 first: a field 0/1 bounty is a rank-1 seat, not a lottery. Only then
  // earliest deadline among field<=paid boards.
  .sort((a, b) => {
    const fa = a.field <= 1 ? 0 : 1, fb = b.field <= 1 ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return Date.parse(a.deadline) - Date.parse(b.deadline);
  });
if (!cand.length) { log("micro: no field<=paid fee<=0.50 text bounty open now."); process.exit(0); }
// Funded submit wallet -> pay the fee. Otherwise, if the owner already paid the fee
// on the site from the main wallet, launch that bounty without needing ABeBZ funds.
let c = null;
if (usdc >= 0.45) c = cand[0];
else {
  for (const x of cand.slice(0, 5)) {
    try {
      const out = execFileSync("node", [`${MF}/tools/kit/cli/makefun.mjs`, "fee", "show", x.slug, "--json"], { encoding: "utf8", timeout: 20000, env: process.env });
      if (/"paid"\s*:\s*true/.test(out)) { c = x; break; }
    } catch {}
  }
}
if (!c) {
  if (Date.now() - (st.lastLog || 0) > 3600_000) {
    st.lastLog = Date.now(); fs.writeFileSync(`${MF}/micro-launch.json`, JSON.stringify(st, null, 2));
    log(`micro: need $0.45 USDC in ${W} (has $${usdc.toFixed(2)}, ${sol.toFixed(4)} SOL) or pay one micro fee on the site; best now ${cand[0].slug} fee $${cand[0].fee}.`);
  }
  process.exit(0);
}
if (a2?.slug === c.slug && a2?.until && Date.parse(a2.until) > Date.now()) process.exit(0);
try { execFileSync("node", [`${MF}/tools/claim.mjs`, "release", "2"], { stdio: "ignore", env: { ...process.env, MF_OWNER_OVERRIDE: "1", MF_PORTFOLIO_RELEASE: "1" }, timeout: 20000 }); } catch {}
pf.assignments = { ...(pf.assignments || {}), "2": { slug: c.slug, lane: "micro", until: c.deadline } };
pf.updated = new Date().toISOString();
fs.writeFileSync(`${MF}/portfolio.json`, JSON.stringify(pf, null, 2));
try { execFileSync("node", [`${MF}/tools/claim.mjs`, "claim", "2", c.slug, "owner"], { stdio: "ignore", env: { ...process.env, MF_PRIORITY_CLAIM: "1", MF_OWNER_OVERRIDE: "1", ...(c.opensAt && Date.parse(c.opensAt) > Date.now() ? { MF_PREOPEN_PREP: "1" } : {}) }, timeout: 30000 }); } catch {}
log(`micro: slot2 → ${c.slug} fee=$${c.fee} field=${c.field}/${c.paid} pot=$${c.pot} deadline=${c.deadline}; launcher will build+pay+submit.`);
console.log(JSON.stringify({ slug: c.slug, deadline: c.deadline, usdc, sol }));
