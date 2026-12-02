#!/usr/bin/env node
// Deterministic context/bridge for the GLM coordinator. The model decides; this tool
// only reads the blackboard and writes directives/nudges atomically. No secrets.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";
import { readStatus } from "/var/mf-agents/tools/status-lib.mjs";

const ROOT = "/root/agent";
const MF = "/var/mf-agents";
const CTX = `${ROOT}/coordinator-context.json`;
const DIR = `${ROOT}/directives.json`;
const NUDGE = `${ROOT}/.nudge-queue.jsonl`;
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const write = (p, v) => fs.writeFileSync(p, JSON.stringify(v, null, 2));
const KEY = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
const now = () => Date.now();
const ACTIONS = new Set(["work", "improve", "submit", "wait", "block"]);

async function api(path) {
  if (!KEY) return null;
  try {
    const r = await fetch("https://make.fun" + path, { headers: { Accept: "application/json", "x-api-key": KEY }, signal: AbortSignal.timeout(15000) });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}
function tailActivity(slot, n = 3) {
  try {
    const lines = fs.readFileSync(`${ROOT}/activity.jsonl`, "utf8").trim().split("\n").slice(-500);
    return lines.map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(x => x && String(x.slot) === String(slot)).slice(-n).map(x => ({ at: x.t, msg: String(x.msg || "").slice(0, 200) }));
  } catch { return []; }
}
function historyOf(slug, n = 6) {
  try {
    return fs.readFileSync(`${MF}/grade-history.jsonl`, "utf8").trim().split("\n").slice(-500)
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(x => x && x.slug === slug).slice(-n);
  } catch { return []; }
}
function headOf(repo) {
  try { return execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim(); } catch { return null; }
}
async function context() {
  const state = read(`${ROOT}/agents-state.json`, { agents: [] });
  const claims = read(`${MF}/claims.json`, { claims: {} }).claims || {};
  const sg = read(`${MF}/scoregap.json`, { bounties: {} }).bounties || {};
  const bases = read(`${MF}/baselines.json`, {});
  const dirs = read(DIR, {});
  const ns = read(`${ROOT}/.nudge-state.json`, {});
  const opp = read(`${MF}/opportunities.json`, {});
  const status = await readStatus({ need: ["api", "grading", "judging"], freshMs: 60000 });
  const slots = [];
  for (const a of state.agents || []) {
    const c = claims[String(a.slot)];
    if (!c?.slug) { slots.push({ slot: a.slot, claim: null, state: { running: !!a.running, blocked: a.blocked || null, idlePaused: !!a.idlePaused, waitingOpen: !!a.waitingOpen }, directive: dirs[String(a.slot)] || null }); continue; }
    const slug = c.slug;
    const q = await api(`/api/competitions/${encodeURIComponent(slug)}/quota`);
    const rec = sg[slug] || Object.values(sg).find(x => x?.slug === slug) || null;
    slots.push({
      slot: a.slot,
      claim: { slug, priority: !!c.priority, opensAt: c.opensAt || null, claimedAt: c.timestamp || null },
      bounty: {
        finalSetDiffers: finalSetDiffers(slug),
        baseline: bases[slug] ?? null,
        deadline: rec?.deadline || null,
        quota: q ? { can_submit: q.can_submit, entries_left: q.entries_left, day_left: q.day?.left, day_reset: q.day?.resets_at, total_left: q.total?.left, hard_left: q.hard_limit?.left, blind: q.blind_round_slot?.available } : null,
        score: rec ? { best_local: rec.best_local, best_size: rec.best_size, commit: rec.commit, iterations: rec.iterations, updated: rec.updated, top_score: rec.top_score, bands: rec.bands, competitive: rec.competitive } : null,
      },
      state: { running: !!a.running, pid: a.pid || null, blocked: a.blocked || null, waitingOpen: !!a.waitingOpen, submitHoldUntil: a.submitHoldUntil || null, quotaBackoffUntil: a.quotaBackoffUntil || null, turns: a.turns || 0, progressSig: a.progressSig || null, progressAt: a.progressAt || null, statusHold: a.statusHold || null, sessionId: a.sessionId || null },
      repoHead: headOf(`${MF}/${a.slot}/${slug}`),
      desk: (() => { try { return JSON.parse(fs.readFileSync(`${MF}/${a.slot}/${slug}-desk.json`, "utf8")); } catch { return null; } })(),
      overtake: (() => {
        try {
          const t = fs.readFileSync(`${MF}/${a.slot}/${slug}-intel.md`, "utf8");
          const rank = /our_rank=(\d+)/.exec(t)?.[1];
          const targetRank = /target_rank=(\d+)/.exec(t)?.[1];
          const targetScore = /target_score=([0-9.]+)/.exec(t)?.[1];
          const delta = /beat target by: ([+-]?[0-9.]+)/.exec(t)?.[1];
          return rank ? { ourRank: Number(rank), targetRank: Number(targetRank), targetScore: targetScore != null ? Number(targetScore) : null, need: delta != null ? Number(delta) : null } : null;
        } catch { return null; }
      })(),
      target: (() => {
        try {
          const t = fs.readFileSync(`${MF}/${a.slot}/${slug}-intel.md`, "utf8");
          const n = (re) => { const m = new RegExp(re).exec(t); return m ? Number(m[1]) : null; };
          return { ourRank: n("our_rank=(\\d+)"), ourScore: n("our_score=([0-9.]+)"), top1: n("top1=([0-9.]+)"),
            paidPlaces: n("paid_places=(\\d+)"), paidRank: n("paid_tier_rank=(\\d+)"), paidScore: n("paid_tier_score=([0-9.]+)"),
            cutRank: n("cut_tier_rank=(\\d+)"), cutScore: n("cut_tier_score=([0-9.]+)"),
            ourSize: n("our_size=(\\d+)"), paidSize: n("paid_size=(\\d+)"), top1Size: n("top1_size=(\\d+)"),
            nextSize: n("next_size=(\\d+)"), nextRank: n("next_rank=(\\d+)"),
            scoreSaturated: /score_saturated=1/.test(t),
            weak: /weak=1/.test(t), position: (/position=([A-Z]+)/.exec(t) || [])[1] || null,
            weakReasons: (/weak_reasons=([^\n]*)/.exec(t) || [])[1] || "" };
        } catch { return null; }
      })(),
      // The three badges on the entry page. Efficiency eligibility is an authorship/build-cost
      // audit; it is free to keep green and owner-visible. Only an efficiency-prize bounty pays it.
      eligibility: (() => {
        try {
          const t = fs.readFileSync(`${MF}/${a.slot}/${slug}-intel.md`, "utf8");
          const b = (k) => { const m = new RegExp(k + "=([01?])").exec(t); return m ? (m[1] === "1" ? true : m[1] === "0" ? false : null) : null; };
          const rr = /our_eligibility_reasons=([^\n]*)/.exec(t)?.[1] || "";
          return { prize: b("our_prize_eligible"), efficiency: b("our_efficiency_eligible"), reasons: rr && rr !== "-" ? rr : "" };
        } catch { return null; }
      })(),
      // The techniques named by the top-3 entries. A nudge to "make the leap" should name one of
      // these, not a cosmetic tweak: this is what the fastest path actually looks like.
      topTechniques: (() => {
        try {
          const t = fs.readFileSync(`${MF}/${a.slot}/${slug}-intel.md`, "utf8");
          const part = t.split("## What the top did")[1] || "";
          return part.split("\n").filter(x => /^#\d+ score=/.test(x)).slice(0, 5).map(x => x.slice(0, 160));
        } catch { return []; }
      })(),
      // True when the top practice titles cannot be copied: the scored set is drawn later.
      topTechniquesUnsafe: finalSetDiffers(slug),
      // The agent's mandatory 5-line fastest-path plan (PLAN.md in the slot folder). If it is
      // missing/stale, the coordinator's first job is to make the agent think before it edits.
      plan: (() => {
        try {
          const p = `${MF}/${a.slot}/PLAN.md`;
          const t = fs.readFileSync(p, "utf8").trim();
          if (!t) return null;
          const st = fs.statSync(p);
          return { text: t.split("\n").map(x => x.trim()).filter(Boolean).slice(0, 6).join("\n").slice(0, 900), ageMin: Math.max(0, Math.round((Date.now() - st.mtimeMs) / 60000)) };
        } catch { return null; }
      })(),
      // Input for the coordinator, not a directive: the tail of the slot's lessons (target #1,
      // leaderboard audit, next lever). The coordinator decides whether to nudge.
      lessonsBrief: (() => { try { return fs.readFileSync(`${MF}/${a.slot}/${slug}-lessons.md`, "utf8").split("\n").slice(-45).join("\n").slice(-1800); } catch { return ""; } })(),
      gradeHistory: historyOf(slug),
      lastActivity: tailActivity(a.slot),
      directive: dirs[String(a.slot)] || null,
      nudge: ns[`nudge:${a.slot}`] || null,
    });
  }
  const opportunities = [...(opp.rank1_suggestions || []), ...(opp.code_suggestions || []), ...(opp.daily_suggestions || []), ...(opp.enterable_now || [])]
    .filter((o, i, arr) => o?.slug && arr.findIndex(x => x?.slug === o.slug) === i)
    .filter(o => (o.field ?? 9999) < 1000 && (o.paid_places ?? 0) >= 10 && (o.fee_usd ?? 0) === 0)
    .slice(0, 8).map(o => ({ slug: o.slug, category: o.category, field: o.field, paid_places: o.paid_places, hours_left: o.hours_left, can_submit: o.can_submit, entries_left: o.entries_left }));
  const out = { at: new Date().toISOString(), status, slots, opportunities, directives: dirs };
  write(CTX, out);
  return out;
}

const [cmd, a, b, c] = process.argv.slice(2);
if (cmd === "context") {
  const o = await context();
  console.log(JSON.stringify({ context: CTX, at: o.at, status: o.status.state, slots: o.slots.map(s => ({ slot: s.slot, slug: s.claim?.slug || null, running: s.state.running, blocked: !!s.state.blocked, quota: s.bounty?.quota, score: s.bounty?.score?.best_local ?? null })) }));
} else if (cmd === "set") {
  const slot = String(a || ""); const action = String(b || ""); const reason = String(c || "").slice(0, 300);
  if (!["1", "2", "3", "4"].includes(slot) || !ACTIONS.has(action)) { console.error("usage: set <1-4> <work|improve|submit|wait|block> [reason] [ttlMin]"); process.exit(1); }
  const ttl = Number(process.argv[6] || 30);
  const d = read(DIR, {});
  d[slot] = { action, reason, at: new Date().toISOString(), until: new Date(now() + ttl * 60000).toISOString(), source: "coordinator" };
  write(DIR, d);
  console.log(`DIRECTIVE slot ${slot}: ${action} (${reason || "-"}) until ${d[slot].until}`);
} else if (cmd === "nudge") {
  const slot = String(a || ""); const text = String(b || "").slice(0, 6000);
  if (!["1", "2", "3", "4"].includes(slot) || !text) { console.error("usage: nudge <1-4> <text>"); process.exit(1); }
  fs.appendFileSync(NUDGE, JSON.stringify({ slot: Number(slot), text, at: now(), by: "coordinator" }) + "\n");
  console.log(`NUDGE queued slot ${slot}`);
} else if (cmd === "clear") {
  const slot = String(a || "");
  const d = read(DIR, {}); delete d[slot]; write(DIR, d); console.log(`CLEARED directive ${slot}`);
} else if (cmd === "ensure") {
  // Safety: setiap slot harus punya direktif valid. Kalau model lupa / tidak ada claim,
  // tulis wait (bukan membiarkan slot tanpa arahan).
  const d = read(DIR, {});
  for (const slot of ["1", "2", "3", "4"]) {
    const cur = d[slot];
    if (cur && (!cur.until || Date.parse(cur.until) > Date.now()) && ACTIONS.has(cur.action)) continue;
    d[slot] = { action: "wait", reason: "belum ada claim/direktif valid; tunggu target layak", at: new Date().toISOString(), until: new Date(now() + 30 * 60000).toISOString() };
  }
  write(DIR, d);
  console.log(JSON.stringify(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, v.action]))));
} else if (cmd === "list") {
  console.log(JSON.stringify(read(DIR, {}), null, 2));
} else {
  console.error("usage: coordinator.mjs context|set|nudge|clear|list");
  process.exit(1);
}
