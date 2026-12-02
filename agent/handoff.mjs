#!/usr/bin/env node
// Compact session handoff: a fresh session/model must inherit the same bounty brain.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const [slot, slug] = process.argv.slice(2);
if (!slot || !slug) { process.exit(0); }
const MF = "/var/mf-agents", ROOT = "/root/agent";
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const claims = read(`${MF}/claims.json`, { claims: {} }).claims || {};
const c = claims[String(slot)];
if (!c?.slug || c.slug !== slug) { console.log(`HANDOFF: claim slot ${slot} bukan ${slug}. Jangan lanjut bounty lain.`); process.exit(0); }
const sg = read(`${MF}/scoregap.json`, { bounties: {} }).bounties?.[slug] || {};
const dirs = read(`${ROOT}/directives.json`, {})[String(slot)] || {};
const st = (read(`${ROOT}/agents-state.json`, { agents: [] }).agents || []).find(a => String(a.slot) === String(slot)) || {};
const desk = (() => { try { return JSON.parse(fs.readFileSync(`${MF}/${slot}/${slug}-desk.json`, "utf8")); } catch { return null; } })();
const lastSubmit = (() => { try { return JSON.parse(fs.readFileSync(`${MF}/${slot}/${slug}-last-submit.json`, "utf8")); } catch { return null; } })();
let dirty = [];
try {
  dirty = execFileSync("git", ["-C", `${MF}/${slot}/${slug}`, "status", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")
    .filter(l => l && !/^\?\? (\.makefun\/|out\/|out\.tar\.gz|node_modules\/)/.test(l));
} catch {}
const paths = {
  repo: `${MF}/${slot}/${slug}`, kit: `${MF}/${slot}/${slug}-kit`,
  criteria: `${MF}/criteria/${slug}.md`, map: `${MF}/${slot}/${slug}-map.md`,
  lessons: `${MF}/${slot}/${slug}-lessons.md`, intel: `${MF}/${slot}/${slug}-intel.md`,
  skills: `${MF}/${slot}/${slug}-skills.md`,
};
const lines = [];
lines.push(`HANDOFF BOUNTY ${slug} (claim tetap; sesi/model boleh berganti)`);
lines.push(`Repo=${paths.repo} Kit=${paths.kit}`);
lines.push(`Baca sekali: criteria=${paths.criteria} map=${paths.map} lessons=${paths.lessons} intel=${paths.intel} skills=${paths.skills}`);
if (sg?.best_local != null) lines.push(`Best real grade: score=${sg.best_local} size=${sg.best_size ?? sg.local_size ?? "?"} commit=${String(sg.commit || "?").slice(0, 12)}`);
if (lastSubmit) lines.push(`Last accepted submit: id=${lastSubmit.id} commit=${String(lastSubmit.commit || "").slice(0, 12)} at=${lastSubmit.at}`);
if (dirty.length) lines.push(`INTERRUPTED DIRTY: ${dirty.length} changed path(s). Jangan reset. Inspeksi, commit WIP yang benar, lalu grade ulang/grade-cache.`);
if (desk) lines.push(`DESK: campaign=${desk.campaign} head=${desk.head} open_unit=${desk.open_unit} allowed=${(desk.allowed_paths || []).join(",")}`);
if (dirs?.action) lines.push(`Coordinator directive: ${dirs.action} — ${String(dirs.reason || "").slice(0, 300)}`);
if (st?.submitHoldUntil) lines.push(`Submit hold until: ${new Date(st.submitHoldUntil).toISOString()} (kerja/grade tetap boleh)`);
if (st?.quotaBackoffUntil) lines.push(`Backoff until: ${new Date(st.quotaBackoffUntil).toISOString()}`);
lines.push(`Aturan: jangan re-explore, jangan ulang percobaan yang sama, jangan relepaskan claim. Satu lever terukur lalu grade/compare.`);
console.log(lines.join("\n"));
