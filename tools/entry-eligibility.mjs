#!/usr/bin/env node
// Report an entry's make.fun eligibility badges (ranked / reward / efficiency) and the exact
// reason a badge is off. Efficiency eligibility is not a score: it is the authorship + build-cost
// audit the platform shows on every entry page and, on bounties that pay an efficiency prize,
// the bar that prize needs. Keep it green for free; never trade score for it.
//
// usage: entry-eligibility.mjs <slug> [submission-id] [--json] [--strict]
import fs from "node:fs";

const args = process.argv.slice(2);
const flags = new Set(args.filter(a => a.startsWith("--")));
const [slug, submissionArg] = args.filter(a => !a.startsWith("--"));
if (!slug) { console.error("usage: entry-eligibility.mjs <slug> [submission-id] [--json] [--strict]"); process.exit(2); }
const MF = "/var/mf-agents";
const key = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
if (!key) { console.error("ELIGIBILITY_FAIL: no make.fun API key"); process.exit(2); }

async function get(p) {
  try {
    const r = await fetch("https://make.fun" + p, { headers: { Accept: "application/json", "x-api-key": key }, signal: AbortSignal.timeout(20_000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

function kitCoverage(slug) {
  for (const dir of [1, 2, 3, 4]) {
    const p = `${MF}/${dir}/${slug}-kit/competition.yaml`;
    try {
      const t = fs.readFileSync(p, "utf8");
      const m = /^min_authored_coverage:\s*([0-9.]+)/m.exec(t);
      const eff = /^- kind:\s*efficiency/m.test(t) || /kind:\s*"efficiency"/.test(t);
      return { min: m ? Number(m[1]) : null, efficiencyPrize: eff, kit: p };
    } catch {}
  }
  return { min: null, efficiencyPrize: null, kit: null };
}

const me = await get("/api/me");
let id = submissionArg || null;
if (!id) {
  const es = (me?.entries || []).filter(e => (e.competition?.slug || e.competition) === slug);
  es.sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
  id = es[0]?.id || null;
}
if (!id) {
  // The submission may exist on the board before /api/me lists it (grading in flight).
  const lb = await get(`/api/competitions/${encodeURIComponent(slug)}/leaderboard`);
  const mine = (lb?.entries || []).find(e => e.you || e.handle === me?.handle || e.handle === me?.user?.handle);
  id = mine?.submission_id || null;
}
if (!id) { console.error(`ELIGIBILITY_PENDING: no entry found for ${slug}`); process.exit(3); }

const sub = await get("/api/submissions/" + encodeURIComponent(id));
if (!sub) { console.error(`ELIGIBILITY_PENDING: submission ${id} not readable yet`); process.exit(3); }
const elig = (sub.scores || []).map(s => s.eligibility).filter(Boolean).pop() || null;
const auth = sub.authorship?.summary || null;
const cost = sub.cost || null;
const kit = kitCoverage(slug);

const out = {
  slug,
  submission_id: id,
  title: sub.title || null,
  status: sub.status || null,
  created_at: sub.created_at || null,
  prize_eligible: elig?.prize_eligible ?? null,
  efficiency_eligible: elig?.efficiency_eligible ?? null,
  reasons: elig?.reasons || [],
  authorship: auth ? {
    lines_total: auth.lines_total,
    authored: auth.authored,
    pasted: auth.pasted,
    read: auth.read,
    absent: auth.absent,
    coverage: Number(auth.authored_coverage),
    need: kit.min,
  } : null,
  cost: cost ? {
    lines: cost.lines,
    partial_lines: cost.partial_lines,
    unpriced_lines: cost.unpriced_lines,
    inconsistent_lines: cost.inconsistent_lines,
    provenance: cost.provenance,
    micro_usd: cost.micro_usd,
    sessions: cost.sessions,
    turns: cost.turns,
  } : null,
  efficiency_prize_in_bounty: kit.efficiencyPrize,
  kit: kit.kit,
};

const fixes = [];
if (out.efficiency_eligible === false) {
  const lowCoverage = out.authorship && out.authorship.need != null && out.authorship.coverage < out.authorship.need;
  if (lowCoverage) fixes.push(`authored coverage ${(out.authorship.coverage * 100).toFixed(1)}% < ${(out.authorship.need * 100).toFixed(0)}%: write EVERY physical line of the deliverable yourself with write/edit in the recorded session; do not keep starter/kit lines or patch main.py through bash/python outside an edit.`);
  if ((out.cost?.partial_lines || 0) > 0) fixes.push(`${out.cost.partial_lines} usage line(s) partial: bundle every build session that has usage; never hand-edit a transcript.`);
  if ((out.cost?.unpriced_lines || 0) > 0) fixes.push(`${out.cost.unpriced_lines} unpriced usage line(s): only use providers/models the bundle can price.`);
  if ((out.cost?.inconsistent_lines || 0) > 0) fixes.push(`${out.cost.inconsistent_lines} inconsistent usage line(s): do not mix or rewrite usage records across sessions.`);
  if (out.reasons.includes("coverage_below_gate")) fixes.push("coverage_below_gate: the transcript does not account for enough of the final code. Final code must be written in-session.");
}

if (flags.has("--json")) {
  console.log(JSON.stringify({ ...out, fixes }, null, 2));
} else {
  const b = (v) => v === true ? "YES" : v === false ? "NO" : "?";
  console.log(`entry:        ${out.submission_id}  ${out.title || ""}`);
  console.log(`status:       ${out.status || "?"}   created ${out.created_at || "?"}`);
  console.log(`ranked prize: ${b(out.prize_eligible)}   efficiency: ${b(out.efficiency_eligible)}   (efficiency prize in this bounty: ${b(out.efficiency_prize_in_bounty)})`);
  if (out.reasons.length) console.log(`reasons:      ${out.reasons.join(", ")}`);
  if (out.authorship) {
    const a = out.authorship;
    console.log(`authorship:   ${a.authored}/${a.lines_total} authored, ${a.read} read, ${a.pasted} pasted, ${a.absent} absent = ${(a.coverage * 100).toFixed(1)}%${a.need != null ? ` (need >= ${(a.need * 100).toFixed(0)}%)` : ""}`);
  }
  if (out.cost) {
    const c = out.cost;
    console.log(`build cost:   $${(Number(c.micro_usd || 0) / 1e6).toFixed(2)} over ${c.turns ?? "?"} turns; ${c.lines} usage lines (${c.partial_lines} partial, ${c.unpriced_lines} unpriced, ${c.inconsistent_lines} inconsistent), provenance ${c.provenance || "?"}`);
  }
  if (fixes.length) {
    console.log("FIX:");
    for (const f of fixes) console.log(" - " + f);
  } else if (out.efficiency_eligible === true) {
    console.log("OK: all three badges are green.");
  }
}

if (flags.has("--strict") && out.efficiency_eligible !== true) process.exit(1);