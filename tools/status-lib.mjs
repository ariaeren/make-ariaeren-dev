// Satu sumber kebijakan status make.fun. Sumber resmi: status.make.fun summary JSON.
import fs from "node:fs";
export const STATUS_CACHE = "/var/mf-agents/status.json";
export const STATUS_URL = "https://status.make.fun/api/v2/summary.json";

export function classifyStatus(summary, need = []) {
  const comps = Object.fromEntries((summary?.components || []).map(c => [c.id, c]));
  const problems = [];
  for (const id of need) {
    const c = comps[id];
    if (!c) { problems.push({ id, state: "unknown", status: "missing" }); continue; }
    const s = String(c.status || "unknown");
    if (s === "operational") continue;
    problems.push({ id, state: s === "degraded_performance" ? "slow" : "hold", status: s });
  }
  // Processing delay yang paused di stage yang kita butuhkan = hold.
  const paused = comps.judging?.processing_delay?.paused || [];
  for (const id of need) {
    if ((id === "grading" && paused.includes("scoring")) || (id === "judging" && paused.includes("judging")) || (id === "api" && paused.includes("intake"))) {
      problems.push({ id, state: "hold", status: "paused" });
    }
  }
  const state = problems.some(p => p.state === "hold" || p.state === "unknown") ? "hold"
    : problems.some(p => p.state === "slow") ? "slow" : "proceed";
  return {
    state,
    problems,
    indicator: summary?.status?.indicator || "unknown",
    description: summary?.status?.description || "unknown",
    updated_at: summary?.page?.updated_at || null,
    observed_at: new Date().toISOString(),
  };
}

export async function readStatus({ need = [], freshMs = 60_000, fixture = null } = {}) {
  let cached = null;
  try { cached = JSON.parse(fs.readFileSync(STATUS_CACHE, "utf8")); } catch {}
  if (!fixture && cached?.at && Date.now() - Date.parse(cached.at) < freshMs && cached.summary) {
    return { ...classifyStatus(cached.summary, need), cached: true, stale: false };
  }
  try {
    let summary;
    if (fixture) summary = JSON.parse(fs.readFileSync(fixture, "utf8"));
    else {
      const r = await fetch(STATUS_URL, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`status HTTP ${r.status}`);
      summary = await r.json();
    }
    if (!fixture) { try { fs.writeFileSync(STATUS_CACHE, JSON.stringify({ at: new Date().toISOString(), summary })); } catch {} }
    return { ...classifyStatus(summary, need), cached: false, stale: false };
  } catch (e) {
    if (cached?.summary) {
      const base = classifyStatus(cached.summary, need);
      // Cache lama TIDAK boleh dianggap proceed saat status tidak bisa diverifikasi.
      return { ...base, state: "hold", problems: [...base.problems, { id: "status", state: "unknown", status: "unreachable-stale" }],
        cached: true, stale: true, error: String(e.message || e) };
    }
    return { state: "hold", problems: need.map(id => ({ id, state: "unknown", status: "no-sample" })), indicator: "unknown", description: "status unreachable", observed_at: new Date().toISOString(), cached: false, stale: true, error: String(e.message || e) };
  }
}
