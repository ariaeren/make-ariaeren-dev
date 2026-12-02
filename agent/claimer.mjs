#!/usr/bin/env node
// Auto-claimer: when participation/referral/quest balance is ready (>= minimum),
// claims everything at once to the account wallet via kit CLI. Surfaces on-chain prize
// claims for the owner (does NOT auto-execute prize claims needing compliance/SOL).
import fs from "node:fs";
import { execFileSync } from "node:child_process";

const CRED = "/root/.makefun/credentials";
const API = "https://make.fun";
const OUT = "/root/agent/claim-status.json";
const CONFIG = "/root/agent/claim-config.json";
const KEY = (() => { try { return JSON.parse(fs.readFileSync(CRED, "utf8")).keys[API].key; } catch { return null; } })();
const WALLET = (() => { try { return JSON.parse(fs.readFileSync(CRED, "utf8")).keys[API].wallet; } catch { return null; } })();
const cfg = (() => { try { return JSON.parse(fs.readFileSync(CONFIG, "utf8")); } catch { return { auto_prize_claim: false }; } })();

const INFRA_KIT = "/var/mf-agents/tools/kit";
// ROOT CAUSE of the claimer-error log: this used to refresh INFRA_KIT from an OLD
// bounty's kit (news-image-20261127, level 63). Every CLI call then printed a benign
// "kit copy is level 63, site is level 92" note to stderr, so the error log was never
// empty. Use the newest real kit from an active slot (all level 92) instead.
function kitDirs() {
  const out = [];
  for (const slot of [1, 2, 3, 4]) {
    try {
      for (const d of fs.readdirSync(`/var/mf-agents/${slot}`)) {
        if (!d.endsWith("-kit")) continue;
        const dir = `/var/mf-agents/${slot}/${d}`;
        try {
          const st = fs.statSync(`${dir}/kit.json`);
          if (fs.existsSync(`${dir}/cli/makefun.mjs`)) out.push({ dir, at: st.mtimeMs });
        } catch {}
      }
    } catch {}
  }
  try {
    const st = fs.statSync(`${INFRA_KIT}/kit.json`);
    if (fs.existsSync(`${INFRA_KIT}/cli/makefun.mjs`)) out.push({ dir: INFRA_KIT, at: st.mtimeMs });
  } catch {}
  return out.sort((a, b) => b.at - a.at);
}
function findCli() {
  // INFRA_KIT is refreshed to the current site kit (level 92); prefer it so the CLI does
  // not print "kit level X vs site 92" notes to stderr. Only fall back to slot kits.
  const infra = INFRA_KIT + "/cli/makefun.mjs";
  if (fs.existsSync(infra)) return infra;
  for (const k of kitDirs()) {
    const c = k.dir + "/cli/makefun.mjs";
    if (fs.existsSync(c)) return c;
  }
  return null;
}
async function jget(p) {
  const r = await fetch(API + p, { headers: { Accept: "application/json", "x-api-key": KEY, "User-Agent": "mf-claimer/1.0" }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) return null;
  try { return await r.json(); } catch { return null; }
}
function write(s) { fs.writeFileSync(OUT, JSON.stringify(s, null, 2)); }

async function main() {
  const status = { updated: new Date().toISOString(), wallet: WALLET, participation: null, last_claim: null, prize_claims_available: [] };
  const rewards = await jget("/api/me/participation-rewards?limit=1");
  const bal = rewards?.balance || null;
  status.participation = bal;
    const cli = findCli();

  if (bal && bal.ready && Number(bal.claimable_usd) >= Number(bal.minimum_usd) && cli && WALLET) {
    try {
      const out = execFileSync("node", [cli, "referrals", "claim", "--destination", WALLET, "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
      let parsed = null; try { parsed = JSON.parse(out); } catch {}
      status.last_claim = { at: new Date().toISOString(), ok: true, result: parsed || out.slice(0, 800) };
      console.log("claimed participation", out.slice(0, 300));
    } catch (e) {
      const msg = String(e.stdout || e.stderr || e.message || e).slice(0, 800);
      status.last_claim = { at: new Date().toISOString(), ok: false, error: msg };
      console.error("claim failed", msg.slice(0, 300));
    }
  } else {
    status.last_claim = { at: new Date().toISOString(), skipped: true, reason: !bal ? "no balance" : !bal.ready ? "below minimum / not ready" : !cli ? "no kit cli" : "no wallet" };
  }

  // on-chain prize claims: surface always; auto-execute ONLY if owner enabled + compliance config present
  if (cli) {
    try {
      const out = execFileSync("node", [cli, "rewards", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000 });
      const d = JSON.parse(out);
      const prizes = (d?.prizes || d?.items || d?.rewards || []).filter(p => p.claim_id || p.claimId);
      status.prize_claims_available = prizes.slice(0, 10).map(p => ({ claim_id: p.claim_id || p.claimId, competition: p.competition?.slug || p.competition, amount_usd: p.amount_usd ?? p.prize_usd, status: p.status }));
      status.prize_auto_claim_enabled = !!cfg.auto_prize_claim;
      if (cfg.auto_prize_claim && cfg.us_person && WALLET) {
        status.prize_claim_results = [];
        for (const p of prizes.slice(0, 3)) {
          const id = p.claim_id || p.claimId;
          const args = [cli, "claim", "--claim", id, "--us-person", cfg.us_person, "--json"];
          if (cfg.tax_form) args.push("--tax-form", cfg.tax_form);
          if (cfg.pay_to) args.push("--pay-to", cfg.pay_to, "--accept-winner-agreement");
          try {
            const r = execFileSync("node", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000 });
            status.prize_claim_results.push({ claim_id: id, ok: true, result: r.slice(0, 500) });
          } catch (e) {
            status.prize_claim_results.push({ claim_id: id, ok: false, error: String(e.stdout || e.stderr || e.message || e).slice(0, 500) });
          }
        }
      }
    } catch {}
  }
  write(status);
}

for (;;) {
  try { await main(); } catch (e) { console.error(String(e?.message || e)); }
  await new Promise(r => setTimeout(r, 600_000));
}
