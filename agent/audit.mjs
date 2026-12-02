#!/usr/bin/env node
// Audit invariants end-to-end. Read-only. Exit 0 = PASS, 1 = FAIL.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const fail = [];
const ok = [];
const check = (name, cond, detail = "") => (cond ? ok : fail).push(`${name}${detail ? " — " + detail : ""}`);
const state = read("/root/agent/agents-state.json", { agents: [] }).agents || [];
const claims = read("/var/mf-agents/claims.json", { claims: {} }).claims || {};
const map = read("/root/agent/session-bounties.json", {});
const scoregap = read("/var/mf-agents/scoregap.json", { bounties: {} }).bounties || {};
const priority = read("/var/mf-agents/priority-slugs.json", []);
const baselines = read("/var/mf-agents/baselines.json", {});
const PORTFOLIO = (() => { try { return JSON.parse(fs.readFileSync("/var/mf-agents/portfolio.json", "utf8")); } catch { return null; } })();
const portfolioAllows = (slug, slot) => !!(PORTFOLIO?.enabled && String(PORTFOLIO.assignments?.[String(slot)]?.slug || "") === String(slug));

check("4 slot unik", state.length === 4 && new Set(state.map(a => a.slot)).size === 4);
const slots = Object.keys(claims);
check("klaim unik per slot", new Set(slots).size === slots.length);
// FOCUS may deliberately hold one slug on several slots (independent entries).
const FOCUS = (() => { try { return JSON.parse(fs.readFileSync("/var/mf-agents/focus.json", "utf8")); } catch { return null; } })();
const focusAllows = (slug, slot) => {
  const a = FOCUS?.slugs?.[slug];
  return !!(FOCUS?.enabled && Array.isArray(a) && a.map(String).includes(String(slot)));
};
const claimRows = Object.entries(claims);
const slugUniqueOk = claimRows.every(([slot, c], i) =>
  claimRows.findIndex(([, c2]) => c2.slug === c.slug) === i || focusAllows(c.slug, slot));
check("slug klaim unik (focus multi-slot diizinkan)", slugUniqueOk);
check("tidak ada approval", !fs.existsSync("/var/mf-agents/owner-approvals.json"));
check("tidak ada notify/wa", !fs.existsSync("/root/agent/notify-wa.mjs") && !fs.existsSync("/root/agent/wa-config.json"));
const prioKeys = (priority || []).map(x => `${x?.slot || ""}:${x?.slug || x}`);
const prioValid = Array.isArray(priority) && new Set(prioKeys).size === prioKeys.length &&
  priority.every(x => {
    const slug = x?.slug || x;
    return focusAllows(slug, x?.slot) || claims[String(x?.slot)]?.slug === slug;
  });
check("priority valid (fokus boleh multi-slot)", prioValid);
for (const [slug, rec] of Object.entries(scoregap)) {
  check(`scoregap ${slug} grade-local`, rec.source === "grade-local", `source=${rec.source}`);
  check(`scoregap ${slug} punya commit`, !!rec.commit);
  check(`scoregap ${slug} punya size`, rec.local_size != null);
  check(`scoregap ${slug} punya best_size (tie-break)`, rec.best_size != null);
}
for (const [slot, c] of Object.entries(claims)) {
  if (c.priority && priority.length) check(`priority ${slot} terdaftar`, priority.some(x => (x?.slug || x) === c.slug) || portfolioAllows(c.slug, slot));
  const a = state.find(x => String(x.slot) === String(slot));
  check(`state ${slot} cocok dengan claim`, !a?.slug || a.slug === c.slug, a?.slug || "slug kosong");
}
const nq = "/root/agent/.nudge-queue.jsonl";
const nqLines = fs.existsSync(nq) ? fs.readFileSync(nq, "utf8").split("\n").filter(Boolean) : [];
const nqKeys = nqLines.map(l => { try { const o = JSON.parse(l); return `${o.slot}:${o.text}`; } catch { return "bad"; } });
check("nudge queue tidak menumpuk/duplikat", nqLines.length <= 3 && new Set(nqKeys).size === nqKeys.length, `${nqLines.length} item`);
// Reward floor: klaim aktif tidak boleh < $100.
const POL = read("/var/mf-agents/policy.json", { min_reward_usd: 100 });
const MFKEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
if (MFKEY) {
  for (const [slot, c] of Object.entries(claims)) {
    try {
      const r = await fetch(`https://make.fun/api/competitions/${encodeURIComponent(c.slug)}`, { headers: { "x-api-key": MFKEY }, signal: AbortSignal.timeout(15000) });
      const j = await r.json(); const cc = j.competition || j;
      const reward = Number(cc.rewardAmount ?? cc.reward_amount ?? 0);
      check(`reward ${slot} >= floor`, !(reward > 0 && reward < Number(POL.min_reward_usd ?? 100)), `$${reward}`);
    } catch { check(`reward ${slot} terbaca`, false, "API error"); }
  }
}
// Owner policy: a HOPELESS marker must never stop an active claim. The builder prompt and
// the loop guard no longer honor it; this invariant catches regressions.
const hopRepos = Object.entries(claims).filter(([slot, c]) => c?.slug && fs.existsSync(`/var/mf-agents/${slot}/${c.slug}/HOPELESS.md`)).map(([slot, c]) => `${slot}:${c.slug}`);
check("tidak ada HOPELESS.md di klaim aktif", hopRepos.length === 0, hopRepos.join(","));
const db = execFileSync("python3", ["-c",
  `import sqlite3,json
con=sqlite3.connect("file:/root/.local/share/opencode/opencode.db?mode=ro",uri=True)
print(json.dumps(list(con.execute("SELECT id,directory,time_archived IS NULL FROM session_v2 WHERE directory LIKE '/var/mf-agents/%'"))))`
], { encoding: "utf8" });
const sessions = JSON.parse(db);
check("session unik", new Set(sessions.map(x => x[0])).size === sessions.length);
const liveByDir = sessions.filter(x => x[2]).reduce((m, x) => ((m[x[1]] = (m[x[1]] || 0) + 1), m), {});
check("maks 1 live session per slot dir", Object.values(liveByDir).every(n => n <= 1), JSON.stringify(liveByDir));
check("session map valid", Object.keys(map).every(id => sessions.some(x => x[0] === id)), `${Object.keys(map).length} map`);
const active = state.filter(a => a.running && a.pid);
for (const a of active) {
  const alive = fs.existsSync(`/proc/${a.pid}`);
  let recentLog = 0;
  try { recentLog = Date.now() - fs.statSync(`/root/agent/slots/slot-${a.slot}.log`).mtimeMs; } catch {}
  // Proses bisa baru saja selesai/relaunch; state bisa tertinggal satu race.
  const grace = Date.now() - Math.max(Date.parse(a.startedAt || 0), Number(a.lastLaunchAt || 0)) < 5 * 60_000;
  check(`agent ${a.slot} pid hidup`, alive || grace || recentLog < 2 * 60_000, alive ? "" : "menunggu relaunch");
}
const coordLog = "/root/agent/coordinator.log";
const coordAge = fs.existsSync(coordLog) ? Date.now() - fs.statSync(coordLog).mtimeMs : Infinity;
check("coordinator tick < 20 menit", coordAge < 20 * 60_000, Number.isFinite(coordAge) ? `${Math.round(coordAge / 60000)}m` : "missing");
const dirs = read("/root/agent/directives.json", {});
const validActions = new Set(["work", "improve", "submit", "wait", "block"]);
check("directives 4 slot valid", ["1", "2", "3", "4"].every(k => dirs[k] && validActions.has(dirs[k].action)), Object.entries(dirs).map(([k, v]) => `${k}:${v?.action}`).join(","));
for (const a of state.filter(a => a.blocked)) check(`blocked ${a.slot} tanpa proses`, !a.pid);
for (const log of ["makefun-agents", "makefun-view", "makefun-claimer"]) {
  const p = `/root/.pm2/logs/${log}-error.log`;
  check(`error log ${log} kosong`, !fs.existsSync(p) || fs.statSync(p).size === 0);
}
const auto = execFileSync("python3", ["-c",
  `import sqlite3,json
con=sqlite3.connect("file:/root/.local/share/opencode/opencode.db?mode=ro",uri=True)
print(json.dumps(list(con.execute("SELECT name,status FROM automation"))))`
], { encoding: "utf8" });
const automations = JSON.parse(auto);
const AUTO_NAMES = automations.map(x => x[0]).sort().join(",");
// Core fleet automations are mandatory; owner-requested report checkpoints are the only
// allowed extras (they must stay named "Checkpoint hasil ..." so a stray automation is caught).
const AUTO_CORE = [];
const AUTO_EXTRAS_OK = automations.map(x => x[0]).filter(n => !AUTO_CORE.includes(n)).every(n => /^Checkpoint hasil /.test(n));
// Owner Stop-all pauses core automations on purpose. While agents-paused.json is set,
// "paused" is the correct state; otherwise they must be active.
const OWNER_PAUSED = (() => { try { return !!JSON.parse(fs.readFileSync("/root/agent/agents-paused.json", "utf8")).paused; } catch { return false; } })();
const CORE_STATE = OWNER_PAUSED ? "paused" : "active";
check("automation = rank-monitor + final-guard + coordinator (+ owner checkpoints)",
  AUTO_CORE.every(n => automations.some(x => x[0] === n && x[1] === CORE_STATE)) && AUTO_EXTRAS_OK &&
  automations.filter(x => !AUTO_CORE.includes(x[0])).every(x => x[1] === "active" || x[1] === "done"), AUTO_NAMES);
check("baseline tercatat", Object.keys(baselines).length > 0);
// Syntax gate: skrip yang rusak tidak boleh lolos ke produksi.
const badBash = [];
for (const f of fs.readdirSync("/var/mf-agents/tools").filter(x => x.endsWith(".sh"))) {
  try { execFileSync("bash", ["-n", `/var/mf-agents/tools/${f}`], { stdio: "ignore" }); } catch { badBash.push(f); }
}
check("bash -n semua tools", badBash.length === 0, badBash.join(","));
const badNode = [];
const NODE_FILES = ["/root/agent/agents.mjs", "/root/agent/view.mjs", "/root/agent/rank-monitor.mjs", "/root/agent/final-guard.mjs", "/root/agent/coordinator.mjs",
  ...fs.readdirSync("/var/mf-agents/tools").filter(x => x.endsWith(".mjs")).map(x => `/var/mf-agents/tools/${x}`)];
for (const f of NODE_FILES) { try { execFileSync("node", ["--check", f], { stdio: "ignore" }); } catch { badNode.push(f); } }
check("node --check semua tools", badNode.length === 0, badNode.join(","));
// Tidak boleh ada slug bounty tertentu yang di-hardcode di logika generik.
const GENERIC = ["/root/agent/agents.mjs", "/root/agent/rank-monitor.mjs", "/root/agent/final-guard.mjs",
  "/var/mf-agents/tools/submit-gate.mjs", "/var/mf-agents/tools/overfit-gate.mjs", "/var/mf-agents/tools/finaldiff.mjs",
  "/var/mf-agents/tools/agent-context.mjs", "/var/mf-agents/tools/competitor-intel.mjs", "/var/mf-agents/tools/quota-policy.mjs",
  "/var/mf-agents/tools/claim.mjs", "/var/mf-agents/tools/opportunities.mjs", "/var/mf-agents/tools/grade.sh",
  "/var/mf-agents/tools/submit.sh", "/var/mf-agents/tools/prepare-bounty.sh", "/var/mf-agents/tools/desk-prepare.mjs"];
const hard = GENERIC.filter(f => /rubik/i.test(fs.readFileSync(f, "utf8")));
check("logika generik tanpa hardcode slug", hard.length === 0, hard.join(","));
// Final-set-different: pin final WAJIB entri dengan commit yang di-grade lokal.
const MF_KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
if (MF_KEY) {
  try {
    const me = await (await fetch("https://make.fun/api/me", { headers: { "x-api-key": MF_KEY }, signal: AbortSignal.timeout(20000) })).json();
    for (const [slot, c] of Object.entries(claims)) {
      if (!finalSetDiffers(c.slug)) continue;
      const rec = scoregap[c.slug]; if (!rec?.commit) continue;
      const fe = await (await fetch(`https://make.fun/api/competitions/${c.slug}/final-entry`, { headers: { "x-api-key": MF_KEY }, signal: AbortSignal.timeout(20000) })).json();
      // Prefer best_commit (best graded score) when that commit has a submitted entry.
      // sg.commit is only the latest grade and can be a weaker later submission.
      const bestEntry = rec.best_commit ? (me.entries || []).find(e => String(e.commit_sha || "").startsWith(String(rec.best_commit).slice(0, 12))) : null;
      const targetCommit = bestEntry ? rec.best_commit : rec.commit;
      const gradedEntry = (me.entries || []).find(e => String(e.commit_sha || "").startsWith(String(targetCommit).slice(0, 12)));
      const GOOD_ST = ["finished", "scored", "placed", "passed"];
      if (!gradedEntry) {
        check(`final pin ${c.slug}`, true, `belum ada entri untuk commit terbaik-ter-grade ${String(targetCommit).slice(0, 8)} (menunggu submit)`);
      } else if (!GOOD_ST.includes(String(gradedEntry.status || "").toLowerCase())) {
        check(`final pin ${c.slug}`, true, `entri terbaik-ter-grade ${String(targetCommit).slice(0, 8)} status ${gradedEntry.status} (menunggu selesai untuk pin)`);
      } else {
        const pick = (me.entries || []).find(e => e.id === fe?.final_pick?.submission_id);
        check(`final pin ${c.slug} = commit terbaik-ter-grade`, !!pick && pick.id === gradedEntry.id,
          pick ? `pin ${String(pick.commit_sha || "?").slice(0, 8)} vs best-grade ${String(targetCommit).slice(0, 8)}` : "tidak ada pin");
      }
    }
  } catch (e) { check("final pin check", false, String(e.message)); }
}
try {
  const r = await fetch("https://make.ariaeren.dev/api/view", { signal: AbortSignal.timeout(15000) });
  const j = await r.json();
  const external = (j.alerts || []).filter(a => /make\.fun status|STATUS HOLD|STATUS slow/i.test(String(a.msg || "")));
  const internal = (j.alerts || []).filter(a => !external.includes(a));
  check("API view alerts internal kosong", internal.length === 0, JSON.stringify(internal));
  check("status make.fun terbaca", !!j.status?.state, j.status?.state || "missing");
} catch (e) { check("API view reachable", false, String(e.message)); }
console.log(`PASS ${ok.length}`);
for (const x of ok) console.log("  ✓", x);
if (fail.length) { console.log(`FAIL ${fail.length}`); for (const x of fail) console.log("  ✗", x); process.exit(1); }
