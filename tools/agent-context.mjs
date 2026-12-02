#!/usr/bin/env node
// Compact repository map + lessons for a bounty. Inspired by codegraph/Graft (navigation
// instead of whole-file reads) and claude-mem/agentmemory (top-K lessons instead of logs).
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const [slug, repo, slot] = process.argv.slice(2);
if (!slug || !repo) { console.error("usage: agent-context.mjs <slug> <repo> [slot]"); process.exit(1); }
const MF = "/var/mf-agents";
const out = (slot ? `${MF}/${slot}` : MF);
try { fs.mkdirSync(out, { recursive: true }); } catch {}
let files = [];
try { files = execFileSync("git", ["-C", repo, "ls-files"], { encoding: "utf8", timeout: 20000 }).trim().split("\n").filter(Boolean); } catch {}
const mapLines = [];
const pick = files.filter(f => !/^(vendor|node_modules|dist|build|\.git)\//.test(f) && /\.(ts|js|mjs|py|json|md)$/.test(f)).slice(0, 80);
for (const f of pick) {
  let p = `${repo}/${f}`; let st; try { st = fs.statSync(p); } catch { continue; }
  if (!st.isFile() || st.size > 120_000) continue;
  let txt = ""; try { txt = fs.readFileSync(p, "utf8"); } catch { continue; }
  const hits = [];
  for (const line of txt.split("\n")) {
    const m = line.match(/^\s*(export\s+)?(async\s+)?(function|class|def|const|let|interface|type)\s+([A-Za-z_$][\w$]*)/);
    if (m) hits.push(m[4]);
    if (hits.length >= 4) break;
  }
  mapLines.push(`- ${f}${hits.length ? `: ${[...new Set(hits)].join(", ")}` : ""}`);
}
const mapPath = `${out}/${slug}-map.md`;
fs.writeFileSync(mapPath, `# Repo map — ${slug}\n\nBaca ini dulu; jangan ls/read seluruh repo.\n\n${mapLines.join("\n")}\n`);
// Lessons: filter relevant, keyword score, top 4.
let lessons = [];
for (const file of ["lessons.jsonl", "grade-history.jsonl"]) {
  try {
    lessons.push(...fs.readFileSync(`${MF}/${file}`, "utf8").trim().split("\n").map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean));
  } catch {}
}
// Lessons need a note; grade-history rows without a note are not advice.
lessons = lessons.filter(x => (x.slug === slug || x.category === slug) && x.note);
const words = new Set(slug.split(/[-_]/).filter(w => w.length > 3));
const scored = lessons.map(l => ({ l, n: ((l.note || "") + " " + (l.title || "")).toLowerCase().split(/\W+/).filter(w => words.has(w)).length }))
  .sort((a, b) => b.n - a.n || Number(b.l.score || 0) - Number(a.l.score || 0)).slice(0, 4);
const lessonPath = `${out}/${slug}-lessons.md`;
fs.writeFileSync(lessonPath, `# Lessons — ${slug}\n\n${scored.length ? scored.map(({ l }) => `- ${l.at || ""} score=${l.score ?? "?"} size=${l.size ?? "?"}: ${String(l.note || "").slice(0, 240)}`).join("\n") : "- belum ada lesson; jangan ulangi eksplorasi yang sama."}\n`);
console.log(`AGENT_CONTEXT: MAP=${mapPath} LESSONS=${lessonPath} files=${pick.length}`);
console.log(`Baca MAP + LESSONS sekali. Jangan ls/find/read seluruh repo.`);
