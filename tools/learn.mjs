#!/usr/bin/env node
// Learn from RESOLVED contests in the same category: what metric wins, top scores, title patterns.
// usage: node learn.mjs <target-slug>   → writes /var/mf-agents/knowledge-<slug>.json
// Public API only. Agents read this before building to aim at the real winning bar.
import fs from "node:fs";
const API = "https://make.fun";
async function jget(p) {
  const r = await fetch(API + p, { headers: { Accept: "application/json", "User-Agent": "mf-learn/1.0" }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) return null;
  try { return await r.json(); } catch { return null; }
}
const slug = process.argv[2];
if (!slug) { console.error("usage: learn.mjs <target-slug>"); process.exit(1); }

const target = await jget(`/api/competitions/${encodeURIComponent(slug)}`);
const category = target?.category || null;
const metric = target?.scoreColumn || target?.score_column || null;

// resolved contests in same category
let resolved = [];
if (category) {
  const d = await jget(`/api/competitions?status=resolved&category=${encodeURIComponent(category)}&limit=12`);
  resolved = d?.items || [];
}
if (!resolved.length) {
  const d = await jget(`/api/competitions?status=resolved&limit=12`);
  resolved = d?.items || [];
}

const lessons = [];
for (const c of resolved.slice(0, 4)) {
  const board = (await jget(`/api/competitions/${c.slug}/leaderboard`)) || (await jget(`/api/competitions/${c.slug}/results`));
  const entries = board?.entries || board?.items || [];
  const top = entries.filter(e => !e.baseline && !e.house).slice(0, 5).map(e => ({
    rank: e.rank, title: e.title, score: e.score ?? e.metrics ?? null, handle: e.handle,
  }));
  lessons.push({
    slug: c.slug, title: c.title, category: c.category,
    score_column: board?.score || c.scoreColumn || null,
    field: c.submissionCount ?? null, top,
  });
}

const out = {
  updated: new Date().toISOString(),
  target: { slug, category, metric },
  resolved_examples: lessons,
  guidance: [
    "Aim at the TOP score of resolved examples, not merely above the cash bar.",
    "Match the published metric exactly; optimize it locally with grade-local before submitting.",
    "Titles are public: keep them plain, no HTML, no handle/repo/secret.",
    "For judge/win-rate bounties, study top titles' tone and brevity; for code bounties, study the metric column and top values.",
  ],
};
const file = `/var/mf-agents/knowledge-${slug}.json`;
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`wrote ${file}: ${lessons.length} resolved examples, category=${category}`);
