#!/usr/bin/env node
// Pick a compact best-practice playbook for the bounty type; write it beside the worker.
import fs from "node:fs";
const [slug, slot] = process.argv.slice(2);
if (!slug) process.exit(1);
const MF = "/var/mf-agents";
let cat = "";
try {
  const y = fs.readFileSync(`${MF}/${slot || "1"}/${slug}-kit/competition.yaml`, "utf8");
  cat = (/^\s*category:\s*(.+)$/m.exec(y) || [])[1]?.trim() || "";
} catch {}
const s = `${slug} ${cat}`.toLowerCase();
let skill = "code";
if (/rubik/.test(s)) skill = "rubiks";
else if (/checker/.test(s)) skill = "checkers";
else if (/desk|spec-jq|pystd/.test(s)) skill = "desk";
else if (/spreadsheet|formula/.test(s)) skill = "spreadsheet";
else if (/btc|trade|market|coin|sharpe|pump|stock|equity/.test(s)) skill = "trading";
else if (/news-image|image|poster|meme|art|picture/.test(s)) skill = "image";
else if (/survival|game|arcade|puzzle|gardening|escape|fighting/.test(s) || /games/i.test(cat)) skill = "games";
else if (/growth|writing/i.test(cat)) skill = "growth";
const src = `${MF}/skills/${skill}.md`;
const out = `${MF}/${slot || "1"}/${slug}-skills.md`;
try { fs.mkdirSync(`${MF}/${slot || "1"}`, { recursive: true }); } catch {}
try { fs.copyFileSync(src, out); } catch { console.error("SKILL_FAIL: no playbook", skill); process.exit(2); }
console.log(`SKILL_CONTEXT: ${out} (${skill})`);
console.log(`Baca sekali: ${out}`);
