#!/usr/bin/env node
// Final-guard (rank-aware): for every OPEN competition where we have finished entries,
// pin our BEST-RANKED (lowest rank) entry as the final. make.fun Force_Last counts the
// LATEST entry, not the best — so a worse re-submission silently throws away a good rank
// (we saw physics rank 83 replaced by a later rank 5501). This recovers the best entry.
// Ranks appear after each judging round; the guard re-pins whenever a better-ranked judged
// entry exists. Skips closed competitions (409) and entries with no rank yet.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";

const API = "https://make.fun";
const ROOT = "/root/agent";
const LOG = `${ROOT}/activity.jsonl`;
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys[API].key; } catch { return null; } })();
const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const log = (msg) => { try { fs.appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), slot: 0, msg }) + "\n"); } catch {} };
const GOOD = ["finished", "scored", "placed", "passed"];

async function jget(p) {
  try { const r = await fetch(API + p, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(20000) }); return r.ok ? await r.json() : null; } catch { return null; }
}
function findCliFor(slug) {
  const cands = [
    `/var/mf-agents/1/${slug}-kit`, `/var/mf-agents/2/${slug}-kit`, `/var/mf-agents/3/${slug}-kit`, `/var/mf-agents/4/${slug}-kit`,
    `/var/mf-agents/${slug}-kit`, "/var/mf-agents/tools/kit", "/var/mf-agents/1/kit", "/var/mf-agents/2/kit", "/var/mf-agents/3/kit", "/var/mf-agents/4/kit",
  ];
  for (const c of cands) { if (fs.existsSync(c + "/cli/makefun.mjs")) return c + "/cli/makefun.mjs"; }
  return null;
}

async function main() {
  try {
    if (JSON.parse(fs.readFileSync("/root/agent/agents-paused.json", "utf8")).paused) {
      console.log("final-guard: skipped — owner paused all agents"); return;
    }
  } catch {}

  // REALTIME only: make.fun /api/me langsung (entries-cache lama telah dihapus).
  const m = await jget("/api/me");
  const cache = m ? { entries: m.entries.map(e => ({ id: e.id, title: e.title, slug: e.competition?.slug || e.competition, status: e.status, at: e.created_at, commit: e.commit_sha })) } : { entries: [] };
  const by = {};
  for (const e of cache.entries || []) { const s = e.slug; if (!s) continue; (by[s] = by[s] || []).push(e); }

  // OWNER PIN: an explicit final pick (e.g. a newer submission with better screenshots)
  // outranks the rank heuristic. Without this, the guard re-pins the best-ranked older
  // entry and throws the newer owner-chosen entry away.
  const PINS = readJSON(`${ROOT}/final-pins.json`, {});
  let pinned = 0, scanned = 0;
  for (const [slug, es] of Object.entries(by)) {
    const owner = PINS[slug]?.submission_id;
    if (owner) {
      const cur = await jget(`/api/competitions/${slug}/final-entry`);
      if (cur && cur.open !== false && cur.final_pick?.submission_id !== owner) {
        const cli = findCliFor(slug);
        if (cli) {
          try {
            execFileSync("node", [cli, "final", slug, owner, "--json"], { encoding: "utf8", timeout: 90000 });
            pinned++; log(`FINAL-GUARD owner-pin: ${slug} → ${String(owner).slice(0, 8)}.`);
            console.log(`owner-pinned ${slug} -> ${String(owner).slice(0, 8)}`);
          } catch (e) { console.error(`  skip owner pin ${slug}: ${String(e.message).slice(0, 80)}`); }
        }
      }
      continue;
    }
    const finished = es.filter(e => GOOD.includes(String(e.status || "").toLowerCase()));
    // FINAL-SET-DIFFERENT: rank dev = cache practice, jadi pin berdasarkan GRADE ASLI
    // (commit yang di-grade lokal), bukan rank dev. Jamin solver umum terbaik tetap final.
    if (finalSetDiffers(slug)) {
      if (!finished.length) continue;
      scanned++;
      const sg = readJSON("/var/mf-agents/scoregap.json", { bounties: {} }).bounties?.[slug];
      // ROOT CAUSE: sg.commit is the LATEST grade, not the BEST grade. A later weaker
      // submission (e.g. a later 786,044 after 798,899) was pinned and the better entry lost.
      // Pin the best graded commit when it has a submitted entry; fall back to the latest.
      const bestCommit = sg?.best_commit;
      const bestEntry = bestCommit ? finished.find(e => String(e.commit || "").startsWith(String(bestCommit).slice(0, 12))) : null;
      const targetCommit = bestEntry ? bestCommit : sg?.commit;
      const graded = targetCommit ? finished.find(e => String(e.commit || "").startsWith(String(targetCommit).slice(0, 12))) : null;
      // Belum ada entri untuk commit ter-grade = jangan ubah pin (hindari menurunkan pin ke
      // entri yang belum ter-grade). Force_Last sudah memakai entri terbaru sampai guard berikut.
      if (!graded) continue;
      const target = graded;
      const cur = await jget(`/api/competitions/${slug}/final-entry`);
      if (!cur || cur.open === false) continue;
      if (cur.final_pick?.submission_id === target.id) continue;
      const cli = findCliFor(slug); if (!cli) continue;
      try {
        execFileSync("node", [cli, "final", slug, target.id, "--json"], { encoding: "utf8", timeout: 90000 });
        pinned++; log(`FINAL-GUARD generalisasi: ${slug} → pin entri terbaik-ter-grade ${String(target.id).slice(0, 8)} (commit ${String(target.commit || "?").slice(0, 8)}).`);
        console.log(`pinned ${slug} -> ${String(target.id).slice(0, 8)} (graded)`);
      } catch (e) { console.error(`  skip ${slug}: ${String(e.message).slice(0, 80)}`); }
      continue;
    }
    if (finished.length < 2) continue; // need a choice; single entry = latest is fine
    scanned++;
    // best rank per our entry, from judged rounds
    const rounds = await jget(`/api/competitions/${slug}/rounds`);
    if (!rounds || !(rounds.results || []).length) continue;
    const rankOf = {};
    for (const rd of rounds.results) for (const e of (rd.entries || [])) {
      if (!finished.some(f => f.id === e.submission_id) || e.rank == null) continue;
      if (rankOf[e.submission_id] == null || e.rank < rankOf[e.submission_id]) rankOf[e.submission_id] = e.rank;
    }
    const ranked = Object.entries(rankOf).sort((a, b) => a[1] - b[1]);
    if (!ranked.length) continue;
    const [bestId, bestRank] = ranked[0];
    // current pick
    const cur = await jget(`/api/competitions/${slug}/final-entry`);
    if (cur && (cur.final_pick?.submission_id === bestId)) continue; // already best
    const cli = findCliFor(slug); if (!cli) continue;
    // is it open?
    if (cur && cur.open === false) continue;
    try {
      execFileSync("node", [cli, "final", slug, bestId, "--json"], { encoding: "utf8", timeout: 90000 });
      pinned++; log(`FINAL-GUARD rank-aware: ${slug} → pin BEST rank #${bestRank} (${bestId.slice(0, 8)}).`);
      console.log(`pinned ${slug} -> #${bestRank} ${bestId.slice(0, 8)}`);
    } catch (e) { console.error(`  skip ${slug}: ${String(e.message).slice(0, 80)}`); }
  }
  console.log(`final-guard ${new Date().toISOString()}: scanned ${scanned}, pinned ${pinned}`);
}
await main();
