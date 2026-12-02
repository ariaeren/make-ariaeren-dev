#!/usr/bin/env node
// Deterministic policy engine: computes the SAFE next action and target for every slot.
// The LLM coordinator is only invoked when the situation is genuinely ambiguous.
import fs from "node:fs";
const ROOT = "/root/agent", MF = "/var/mf-agents";
const read = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const ctx = read(`${ROOT}/coordinator-context.json`, { slots: [] });
const rm = read(`${ROOT}/rank-monitor.json`, { bounties: [] });
const sg = read(`${MF}/scoregap.json`, { bounties: {} }).bounties || {};
const dirs = read(`${ROOT}/directives.json`, {});
const nstate = read(`${ROOT}/.nudge-state.json`, {});
const now = Date.now();
const tier = (rank, floor = 50) => rank == null || rank > floor ? floor : rank > 10 ? 10 : rank > 5 ? 5 : rank > 2 ? 2 : 1;
function intel(slot, slug) {
  try {
    const t = fs.readFileSync(`${MF}/${slot}/${slug}-intel.md`, "utf8");
    const n = (re) => Number((new RegExp(re).exec(t) || [])[1]);
    return { ourRank: n("our_rank=(\\d+)") || null, top1: n("top1=([0-9.]+)") || null, top1Size: n("top1_size=([0-9.]+)") || null, paidPlaces: n("paid_places=(\\d+)") || 50, paidRank: n("paid_tier_rank=(\\d+)") || null, paidScore: n("paid_tier_score=([0-9.]+)") || null, cutRank: n("cut_tier_rank=(\\d+)") || null, cutScore: n("cut_tier_score=([0-9.]+)") || null, targetScore: n("target_score=([0-9.]+)") || null };
  } catch { return {}; }
}
const out = { at: new Date().toISOString(), need_model: false, slots: {}, reasons: [] };
for (const s of ctx.slots || []) {
  const slot = String(s.slot), slug = s.claim?.slug || null;
  if (!slug) { out.slots[slot] = "wait"; out.reasons.push(`slot ${slot}: tidak ada claim`); continue; }
  if (s.state?.waitingOpen || (s.claim?.opensAt && now < Date.parse(s.claim.opensAt))) {
    out.slots[slot] = "wait"; out.reasons.push(`slot ${slot}: menunggu opening`); continue;
  }
  const rec = sg[slug] || {};
  const rankRow = (rm.bounties || []).find(x => x.slug === slug);
  const it = intel(slot, slug);
  // PORTFOLIO MODE (money first): each slot has a lane. Paid places are the target;
  // #1 is upside only after the paid floor. A live paid position is defended, never
  // gambled. An empty slot stays idle unless a positive-EV target exists.
  const pf = read(`${MF}/portfolio.json`, null);
  if (pf?.enabled) {
    const asg = pf.assignments?.[slot];
    const rank = rankRow?.rank ?? it.ourRank ?? null;
    const local = rec.local_score ?? rec.best_local ?? null;
    const localSize = rec.local_size ?? rec.best_size ?? null;
    const paidPlaces = Number(it.paidPlaces || 50);
    const paidScore = it.paidScore ?? null;
    const top1 = it.top1 ?? null;
    const q = s.bounty?.quota || {};
    const canSubmit = q.can_submit === true && (q.entries_left == null || q.entries_left > 0);
    const dailyOut = q.day_left === 0;
    const lastSubmit = read(`${MF}/${slot}/${slug}-last-submit.json`, null);
    const submittedThis = !!(lastSubmit && rec.commit && String(lastSubmit.commit) === String(rec.commit));
    const paidReached = paidScore != null && local != null && Number(local) >= Number(paidScore);
    let action = "improve", reason = "";
    if (!asg?.slug) {
      action = "wait";
      reason = "PORTFOLIO: tidak ada target EV positif — idle (hemat token, jangan entry lemah).";
    } else if (asg.lane === "defend" || (rank != null && rank <= paidPlaces)) {
      action = "improve";
      reason = rank != null && rank > paidPlaces
        ? `RE-ENTER paid ${slug}: rank #${rank} > paid ${paidPlaces}. Perbaiki satu weakness terukur; submit hanya yang lebih baik.`
        : `DEFEND paid #${rank ?? "?"}/${paidPlaces} ${slug} until ${asg.until}. Jangan submit yang lebih buruk; hanya improvement tervalidasi.`;
    } else if (local != null && Number(local) > 0 && canSubmit && !dailyOut && !submittedThis && (paidScore == null || paidReached)) {
      action = "submit";
      reason = `PAID-FIRST ${slug}: local ${local}${paidScore != null ? ` >= paid ${paidScore}` : ""}; submit best latest, lalu defend.`;
    } else if (local != null && Number(local) > 0 && (dailyOut || submittedThis || !canSubmit)) {
      action = "improve";
      reason = `RANK-1 ${slug}: paid floor ${paidScore ?? "?"}; graded ${local}${submittedThis ? " (sudah disubmit)" : dailyOut ? " (kuota harian habis)" : " (submit belum tersedia)"} — improve, submit setelah reset/opening.`;
    } else {
      action = "improve";
      reason = `RANK-1 ${slug}: ${local ?? "?"} < paid floor ${paidScore ?? "?"} / #1 ${top1 ?? "?"}; kejar #1, jangan entry lemah.`;
    }
    dirs[slot] = { action, reason: reason.slice(0, 400), at: out.at, until: new Date(now + 60 * 60000).toISOString(), source: "portfolio", lane: asg?.lane || null };
    out.slots[slot] = action;
    out.reasons.push(`slot ${slot}: ${reason}`);
    continue;
  }
  // FOCUS MODE (owner: top 1 + hold until the event ends). Deterministic and independent
  // of the LLM coordinator: one target per slot, first-mover submit, defend #1, and the
  // LAST submission before the deadline must be the best one.
  const focusCfg = read(`${ROOT}/focus.json`, null);
  const isFocus = !!(focusCfg?.enabled && focusCfg.slugs?.[slug]);
  if (isFocus) {
    const rank = rankRow?.rank ?? it.ourRank ?? null;
    const local = rec.local_score ?? rec.best_local ?? null;
    const localSize = rec.local_size ?? rec.best_size ?? null;
    const top1 = it.top1 ?? rankRow?.topScore ?? null;
    const topSize = it.top1Size ?? null;
    const boardEntries = Number(rankRow?.entries ?? 0);
    const firstMove = !boardEntries && !(rankRow?.ourScore);
    const q = s.bounty?.quota || {};
    const canSubmit = q.can_submit === true && (q.entries_left == null || q.entries_left > 0);
    const dailyOut = q.day_left === 0;
    const lastSubmit = read(`${MF}/${slot}/${slug}-last-submit.json`, null);
    const submittedThis = !!(lastSubmit && rec.commit && String(lastSubmit.commit) === String(rec.commit));
    const betterScore = top1 != null && local != null && Number(local) > Number(top1);
    const equalScore = top1 != null && local != null && Math.abs(Number(local) - Number(top1)) < 1e-9;
    const betterSize = equalScore && topSize != null && localSize != null && Number(localSize) < Number(topSize);
    let action = "improve", reason = "";
    if (local != null && Number(local) > 0 && canSubmit && !dailyOut && !submittedThis && (rank !== 1 || firstMove || betterScore || betterSize)) {
      action = "submit";
      reason = `FOCUS ${firstMove ? "first-mover" : rank === 1 ? "defend" : "chase"} #1 ${slug}: graded ${local}${top1 != null ? ` vs #1 ${top1}` : ""}${localSize != null ? `, size ${localSize}B` : ""}. Submit the best latest, then keep improving.`;
    } else if (rank === 1) {
      action = "improve";
      reason = `HOLD #1 ${slug} until ${focusCfg.deadlines?.[slug] || focusCfg.until}: defend, validate determinism, no risky change. Only a strictly better score (then smaller size) may replace the latest entry.`;
    } else if (local != null && Number(local) > 0 && (dailyOut || submittedThis || !canSubmit)) {
      action = "improve";
      reason = `FOCUS ${slug}: graded ${local}${submittedThis ? " (commit sudah disubmit)" : dailyOut ? " (kuota harian habis)" : " (submit belum tersedia)"} — improve score/size, submit after reset/opening.`;
    } else {
      action = "improve";
      reason = `FOCUS rank1-hold ${slug}: belum ada skor valid. Build+grade 10/10 practice in one deterministic 60s run, then submit. Final entry = last submission; never downgrade.`;
    }
    const slotHint = focusCfg.slotDoctrine?.[slot];
    if (slotHint) reason += ` SLOT DOCTRINE: ${slotHint}`;
    dirs[slot] = { action, reason: reason.slice(0, 500), at: out.at, until: new Date(now + 60 * 60000).toISOString(), source: "focus" };
    out.slots[slot] = action;
    out.reasons.push(`slot ${slot}: ${reason}`);
    continue;
  }
  const rank = rankRow?.rank ?? it.ourRank ?? null;
  const paidPlaces = Number(it.paidPlaces || 50);
  // OWNER TARGET = #1 (win the competition). Paid tier and cut are qualification only;
  // never stop at top10/top50. `target_score` is the rank-1 board score when available.
  const targetRank = 1;
  const targetScore = it.top1 || it.targetScore || it.paidScore || null;   // #1 bar
  const cutScore = it.cutScore || it.paidScore || targetScore;  // qualification bar
  const local = rec.local_score ?? rec.best_local ?? null;
  const q = s.bounty?.quota || {};
  const canSubmit = q.can_submit === true && (q.entries_left == null || q.entries_left > 0);
  const dailyOut = q.day_left === 0;
  const isJudge = !targetScore; // no deterministic local target; use quality/rank
  if (s.state?.blocked) {
    const bReason = String(s.state.blocked.reason || "");
    if (/quota|kuota|reset|opening|hold/i.test(bReason)) { out.slots[slot] = "wait"; out.reasons.push(`slot ${slot}: blok kuota/opening -> wait`); }
    else { out.slots[slot] = "improve"; out.reasons.push(`slot ${slot}: bangun strategi baru, jangan menyerah`); }
    continue;
  }
  if (isJudge) {
    out.slots[slot] = "improve";
    out.reasons.push(`slot ${slot}: judge/rank #${rank ?? "?"} -> target #1 (juara); improve kualitas, submit hanya jika jelas lebih baik`);
    continue;
  }
  const lastSubmit = (() => { try { return JSON.parse(fs.readFileSync(`${MF}/${slot}/${slug}-last-submit.json`, "utf8")); } catch { return null; } })();
  const submittedThis = !!(lastSubmit && rec.commit && String(lastSubmit.commit) === String(rec.commit));
  if (local != null && targetScore != null && Number(local) >= Number(targetScore)) {
    if (canSubmit && !dailyOut && !submittedThis) { out.slots[slot] = "submit"; out.reasons.push(`slot ${slot}: ${local} >= target #1 ${targetScore} -> submit juara`); }
    else { out.slots[slot] = "improve"; out.reasons.push(`slot ${slot}: target #1 tercapai; ${submittedThis ? "commit ini sudah disubmit" : "submit ditahan kuota"} — pertahankan #1`); }
    continue;
  }
  // Lolos CUT (kualifikasi 46) tapi belum tier berbayar: submit untuk kualifikasi, JANGAN berhenti improve.
  if (local != null && cutScore != null && Number(local) >= Number(cutScore)) {
    if (canSubmit && !dailyOut && !submittedThis) { out.slots[slot] = "submit"; out.reasons.push(`slot ${slot}: lolos cut ${cutScore}; submit kualifikasi lalu kejar #1 ${targetScore ?? "?"} (paid bukan tujuan)`); }
    else { out.slots[slot] = "improve"; out.reasons.push(`slot ${slot}: lolos cut ${cutScore}, belum #1 ${targetScore ?? "?"} -> improve`); }
    continue;
  }
  out.slots[slot] = "improve";
  out.reasons.push(`slot ${slot}: ${local ?? "?"} < cut ${cutScore ?? "?"} / target #1 ${targetScore ?? "?"}; improve, jangan submit di bawah cut`);
}
// Model hanya setiap 30 menit atau saat ada blocked non-quota; sisanya deterministik.
if (!out.slots || Object.keys(out.slots).length < 4) out.need_model = true;
if ((ctx.slots || []).some(s => s.state?.blocked && !/quota|kuota|reset|opening|hold/i.test(String(s.state.blocked.reason || "")))) out.need_model = true;
if (now - Number(nstate.strategyLastModel || 0) > 30 * 60_000) out.need_model = true;
for (const [slot, action] of Object.entries(out.slots)) {
  if (!["work", "improve", "submit", "wait", "block"].includes(action)) out.need_model = true;
  // The coordinator is the manager. A live coordinator directive wins until its TTL; the
  // deterministic strategy only fills slots the coordinator has not written.
  const prev = dirs[slot];
  if (prev?.source === "coordinator" && Date.parse(prev.until || 0) > now) continue;
  dirs[slot] = { action, reason: (out.reasons.find(r => r.startsWith(`slot ${slot}:`)) || "").slice(0, 300), at: out.at, until: new Date(now + 60 * 60000).toISOString(), source: "strategy" };
}
fs.writeFileSync(`${ROOT}/directives.json`, JSON.stringify(dirs, null, 2));
fs.writeFileSync(`${ROOT}/strategy.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify({ at: out.at, need_model: out.need_model, actions: out.slots }));
