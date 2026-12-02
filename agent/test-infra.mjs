#!/usr/bin/env node
// Non-destructive infrastructure tests. Exit 0 = PASS.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const TOOLS = "/var/mf-agents/tools";
const REPO = "/var/mf-agents/1/nonogram-solver-01-run-20261202";
const SLUG = "nonogram-solver-01-run-20261202";
const results = [];
const run = (file, args, okFn, name, env = {}) => {
  let out = "", code = 0;
  try { out = execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000, env: { ...process.env, ...env } }); }
  catch (e) { code = e.status ?? 1; out = String(e.stdout || "") + String(e.stderr || ""); }
  const ok = okFn({ code, out });
  results.push({ name, ok, code, out: out.trim().split("\n").slice(-2).join(" | ") });
};
run("node", [`${TOOLS}/submit-gate.mjs`, "definitely-not-a-real-bounty-xyz", "0", "deadbeef"], ({ code, out }) => code !== 0 && out.includes("BLOCKED_API"), "API metadata gagal = submit ditolak (fail closed)");
run("node", [`${TOOLS}/submit-gate.mjs`, "tiny-checkers-01-run-20261201", "0", "deadbeef"], ({ code, out }) => code !== 0 && /NO_SCOREGAP|STALE_GRADE/.test(out), "program tanpa grade/stale ditolak (checkers)");
run("node", [`${TOOLS}/submit-gate.mjs`, "best-survival-game-20261130-2200", "0", "deadbeef"], ({ code, out }) => code === 0 && /gate skor dilewati/i.test(out), "judge-only (survival) tidak butuh grade deterministik");
run("node", [`${TOOLS}/submit-gate.mjs`, "u-akun-cuan-melody-in-frame-show-your-symphony-de85daa2", "0", "deadbeef"], ({ code, out }) => code === 0 && /gate skor dilewati/i.test(out), "text-only gate dilewati");
run("node", [`${TOOLS}/overfit-gate.mjs`, REPO, SLUG], ({ code }) => code === 0, "overfit real solver lolos");
const tmp = fs.mkdtempSync("/tmp/overfit-test-");
fs.writeFileSync(`${tmp}/main.ts`, `const CACHE = { "x": "R U R' U'" };\n`);
run("node", [`${TOOLS}/overfit-gate.mjs`, tmp, SLUG], ({ code, out }) => code !== 0 && out.includes("OVERFIT"), "overfit hardcode diblokir");
fs.rmSync(tmp, { recursive: true, force: true });
run("node", [`${TOOLS}/claim.mjs`, "claim", "2", "u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7"], ({ code, out }) => code !== 0 && out.includes("REFUSED"), "paid/low-reward bounty ditolak (dry-run)", { MF_DRY_RUN: "1" });
const CLAIM1 = (() => { try { return JSON.parse(fs.readFileSync("/var/mf-agents/claims.json", "utf8")).claims?.["1"] || null; } catch { return null; } })();
if (CLAIM1?.priority) {
  run("node", [`${TOOLS}/claim.mjs`, "release", "1"], ({ code, out }) => code !== 0 && out.includes("PRIORITAS OWNER"), "priority release agen ditolak");
} else {
  results.push({ name: "priority release agen ditolak", ok: true, code: 0, out: "SKIP: tidak ada klaim priority (test tidak melepas klaim nyata)" });
}
run("bash", [`${TOOLS}/submit.sh`, "/tmp/nope", "/tmp/nope", "/tmp/nope", "--"], ({ code, out }) => code !== 0 && out.includes("--competition"), "submit tanpa slug ditolak (fail closed)");
run("node", [`${TOOLS}/claim.mjs`, "claim", "2", "best-pirate-game-20261130-1000", "owner"], ({ code, out }) => code !== 0 && !/ReferenceError|OWNER_APPROVED/.test(out), "arg owner tanpa env tidak crash");
run("node", ["--input-type=module", "-e", `import { finalSetDiffers } from "${TOOLS}/finaldiff.mjs"; if (!finalSetDiffers("nonogram-solver-01-run-20261202")) process.exit(1); if (!finalSetDiffers("tiny-checkers-01-run-20261201")) process.exit(1); if (finalSetDiffers("btc-race-4h-20261129-1500")) process.exit(2);`], ({ code }) => code === 0, "finaldiff: nonogram+checkers ya, same-set tidak");
run("node", [`${TOOLS}/agent-context.mjs`, SLUG, REPO, "1"], ({ code, out }) => code === 0 && out.includes("AGENT_CONTEXT") && out.includes("LESSONS"), "agent-context: repo map + lessons");
run("node", [`${TOOLS}/skill-context.mjs`, SLUG, "1"], ({ code, out }) => code === 0 && out.includes("SKILL_CONTEXT") && out.includes("nonogram"), "skill-context: playbook per bounty");
run("node", [`${TOOLS}/competitor-intel.mjs`, SLUG, "1"], ({ code, out }) => code === 0 && out.includes("COMPETITOR_INTEL"), "competitor intel top/bar/gap");
run("node", ["--input-type=module", "-e", `import { classifyStatus } from "${TOOLS}/status-lib.mjs"; const c=(st)=>classifyStatus({components:[{id:"api",status:st},{id:"grading",status:st},{id:"judging",status:st}],status:{indicator:"none"}},["api","grading"]).state; if(c("operational")!=="proceed")process.exit(1); if(c("degraded_performance")!=="slow")process.exit(2); if(c("partial_outage")!=="hold")process.exit(3); const p=classifyStatus({components:[{id:"api",status:"operational"},{id:"grading",status:"operational"},{id:"judging",status:"operational",processing_delay:{paused:["scoring"]}}]},["grading"]); if(p.state!=="hold")process.exit(4);`], ({ code }) => code === 0, "status-policy: proceed/slow/hold/paused");
run("node", ["--input-type=module", "-e", `import { classifyQuota } from "${TOOLS}/quota-policy.mjs"; const eq=(a,b)=>{if(a!==b)throw new Error(a+"!="+b)}; eq(classifyQuota({can_submit:true,entries_left:2,day:{left:2},total:{left:8}}).state,"ok"); eq(classifyQuota({can_submit:false,entries_left:0,day:{left:0,resets_at:"2026-12-01T00:00:00Z"},total:{left:8}}).state,"daily"); eq(classifyQuota({can_submit:false,entries_left:0,day:{left:0},total:{left:0}}).state,"total"); eq(classifyQuota({can_submit:false,entries_left:1,day:{left:1},total:{left:5}}).state,"unknown");`], ({ code }) => code === 0, "quota-policy: harian vs total vs ok (semua agent)");
run("node", ["--input-type=module", "-e", `import fs from "node:fs"; const d=JSON.parse(fs.readFileSync("/var/mf-agents/opportunities.json","utf8")); const bad=/boost[-_]?x|post[-_]?x|post-it-on-x|make[-_]?minecraft|gta6-01|recording|(^|[-])site[-]/i; const hit=[...(d.enterable_now||[]),...(d.daily_suggestions||[]),...(d.code_suggestions||[]),...(d.rank1_suggestions||[]),...(d.opportunities||[])].map(o=>o.slug).filter(s=>bad.test(s)); if(hit.length){console.error(hit.join(","));process.exit(1)}`], ({ code }) => code === 0, "feed tidak menyarankan lane manusia");
run("node", ["--input-type=module", "-e", `import { saturatedSizeGate as g } from "${TOOLS}/submit-rules.mjs"; const B={1:1000000,5:1000000,20:1000000,50:1000000}; const S={1:1284,5:2924,20:5239,50:6983}; const cases=[["first 7870 blocks",g({score:1000000,bands:B,bandSizes:S,paidPlaces:50,candidateSize:7870,bestSize:null,hasEntry:false}),false],["first 4115 allows",g({score:1000000,bands:B,bandSizes:S,paidPlaces:50,candidateSize:4115,bestSize:null,hasEntry:false}),true],["equal size blocks",g({score:1000000,bands:B,bandSizes:S,paidPlaces:50,candidateSize:4115,bestSize:4115,hasEntry:true}),false],["live cutoff wins",g({score:1000000,bands:B,bandSizes:S,paidPlaces:50,candidateSize:6000,bestSize:7000,hasEntry:true,paidCutoffSize:5897}),false],["not saturated allows",g({score:781084,bands:{1:843270,50:843270},bandSizes:{1:357,50:2547},paidPlaces:50,candidateSize:13312,bestSize:13312,hasEntry:true}),true]]; for(const [n,r,want] of cases){if(r.ok!==want){console.error(n+": "+JSON.stringify(r));process.exit(1)}}`], ({ code }) => code === 0, "submit-rules: saturation size cutoff (blocks weak, allows packed)");
const dtmp = fs.mkdtempSync("/tmp/duptree-test-");
try {
  execFileSync("git", ["-C", dtmp, "init", "-q"]);
  execFileSync("git", ["-C", dtmp, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", dtmp, "config", "user.name", "t"]);
  fs.writeFileSync(`${dtmp}/main.ts`, "a\n");
  execFileSync("git", ["-C", dtmp, "add", "main.ts"]);
  execFileSync("git", ["-C", dtmp, "commit", "-qm", "A"]);
  const a = execFileSync("git", ["-C", dtmp, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  execFileSync("git", ["-C", dtmp, "commit", "--allow-empty", "-qm", "B"]);
  run("node", [`${TOOLS}/duplicate-tree.mjs`, dtmp, a], ({ code }) => code !== 0, "duplicate-tree: empty commit blocked");
  fs.appendFileSync(`${dtmp}/main.ts`, "b\n");
  execFileSync("git", ["-C", dtmp, "add", "main.ts"]);
  execFileSync("git", ["-C", dtmp, "commit", "-qm", "C"]);
  run("node", [`${TOOLS}/duplicate-tree.mjs`, dtmp, a], ({ code }) => code === 0, "duplicate-tree: changed tree allowed");
} finally { fs.rmSync(dtmp, { recursive: true, force: true }); }
run("node", ["/root/agent/audit.mjs"], ({ code }) => code === 0, "audit invariants PASS");
const fail = results.filter(r => !r.ok);
for (const r of results) console.log(`${r.ok ? "✓" : "✗"} ${r.name}${r.ok ? "" : ` [exit ${r.code}] ${r.out}`}`);
if (fail.length) { console.log(`FAIL ${fail.length}/${results.length}`); process.exit(1); }
console.log(`PASS ${results.length}/${results.length}`);
