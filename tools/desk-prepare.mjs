#!/usr/bin/env node
// Prepare a desk/v1 bounty: join round, fetch campaign repo at head, extract open finding.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const [slot, slug, kit, repo] = process.argv.slice(2);
if (!slot || !slug || !kit) { console.error("usage: desk-prepare.mjs <slot> <slug> <kit> [repo]"); process.exit(2); }
const KP = "/var/makefun/keypair.json";
const cli = `${kit}/cli/makefun.mjs`;
if (!fs.existsSync(cli)) { console.error("DESK_PREP_FAIL: kit cli tidak ada"); process.exit(3); }
const m = /^desk-(.+?)-\d{8}$/.exec(slug);
const campaign = process.env.DESK_CAMPAIGN || (m ? m[1] : slug.replace(/^desk-/, ""));
const run = (args, opts = {}) => execFileSync("node", [cli, ...args], { encoding: "utf8", timeout: 120000, ...opts }).trim();
// 1) Join the round (idempotent; "already joined" is fine).
let join = "";
try { join = run(["desk", "join", "--campaign", campaign, "--keypair", KP, "--json"]); } catch (e) { join = String(e.stdout || e.message || "").slice(0, 500); }
// 2) Campaign metadata + open finding/head.
let next = null, campaignDoc = null;
try { next = JSON.parse(run(["desk", "next", "--campaign", campaign, "--json", "--keypair", KP])); } catch {}
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
try {
  const r = await fetch(`https://make.fun/api/desk/campaigns/${encodeURIComponent(campaign)}`, { headers: { "x-api-key": KEY }, signal: AbortSignal.timeout(20000) });
  if (r.ok) campaignDoc = await r.json();
} catch {}
const open = next?.data?.open || null;
const repoUrl = campaignDoc?.campaign?.record?.repo_url || campaignDoc?.record?.repo_url || null;
const head = open?.head || campaignDoc?.campaign?.record?.head || null;
const unit = open?.unit_id || null;
const allowed = open?.allowed_paths || campaignDoc?.campaign?.record?.allowed_paths || [];
if (!repoUrl || !head || !unit) {
  console.error(`DESK_PREP_FAIL: campaign ${campaign} belum lengkap (repo=${repoUrl}, head=${head}, unit=${unit})`);
  process.exit(4);
}
// 3) Clone/fetch the campaign repo at the current head. Never keep a generic empty repo.
if (!fs.existsSync(`${repo}/.git`)) {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["clone", "--quiet", repoUrl, repo], { stdio: "ignore", timeout: 180000 });
} else {
  try { execFileSync("git", ["-C", repo, "remote", "get-url", "origin"], { stdio: "ignore" }); } catch { execFileSync("git", ["-C", repo, "remote", "add", "origin", repoUrl]); }
  execFileSync("git", ["-C", repo, "fetch", "--quiet", "origin"], { stdio: "ignore", timeout: 180000 });
}
try { execFileSync("git", ["-C", repo, "checkout", "--quiet", head], { stdio: "ignore" }); }
catch { execFileSync("git", ["-C", repo, "checkout", "--quiet", "-B", "work", head], { stdio: "ignore" }); }
const ctx = { campaign, slug, repo: repoUrl, head, open_unit: unit, allowed_paths: allowed, joined: /already joined|joined/i.test(join), join_output: join.slice(0, 300), at: new Date().toISOString() };
try { execFileSync("node", ["/var/mf-agents/tools/agent-context.mjs", slug, repo, slot], { stdio: "ignore", timeout: 30000 }); } catch {}
try { execFileSync("node", ["/var/mf-agents/tools/competitor-intel.mjs", slug, slot], { stdio: "ignore", timeout: 30000 }); } catch {}
try { execFileSync("node", ["/var/mf-agents/tools/skill-context.mjs", slug, slot], { stdio: "ignore", timeout: 30000 }); } catch {}
fs.writeFileSync(`/var/mf-agents/${slot}/${slug}-desk.json`, JSON.stringify(ctx, null, 2));
console.log(`DESK_READY: campaign=${campaign} repo=${repoUrl} head=${head.slice(0, 10)} unit=${unit}`);
console.log(`BUILD BRIEF (DESK/v1 — environment READY):`);
console.log(`  Campaign : ${campaign} (${ctx.joined ? "already joined" : "joined now"})`);
console.log(`  Repo     : ${repo} @ ${head}`);
console.log(`  Design   : ${repo}/DESIGN.md and ${repo}/design/dag.json`);
console.log(`  Open unit: ${unit}`);
console.log(`  Allowed  : ${allowed.join(", ")}`);
console.log(`  Context  : /var/mf-agents/${slot}/${slug}-desk.json`);
console.log(`  Submit one finding (files inside allowed paths):`);
console.log(`    bash /var/mf-agents/tools/desk-submit.sh ${kit} <file...> --unit ${unit} --made-from ${head}`);
console.log(`  Status   : cd ${kit} && node cli/makefun.mjs desk status <submission> --wait`);
console.log(`  RULE: one finding per submission; first finding is G01 (no parents). Do NOT use submit.sh/grade.sh/scoregap for desk.`);
