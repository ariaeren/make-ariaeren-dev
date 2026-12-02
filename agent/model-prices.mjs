// Verified list-price resolver (models.dev catalog). The OpenCode provider may bill a
// token plan at $0 marginal; this table is the published list price used for ESTIMATES.
import fs from "node:fs";
const FILE = "/var/mf-agents/models-dev.json";
let DATA = null;
try { DATA = JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { DATA = {}; }
const clean = (x) => String(x || "").split("/").pop().replace(/^~/, "");
const ALIASES = {
  "alibaba-token-plan": ["alibaba", "alibaba-cn", "llmgateway-providers"],
  "nexrouter": ["llmgateway-providers", "deepseek", "arcee"],
  "freemodel": ["freemodel", "openrouter"],
};
export function priceFor(modelId) {
  const [provRaw, ...rest] = String(modelId || "").split("/");
  const base = clean(rest.join("/") || modelId);
  const aliases = ALIASES[provRaw] || [provRaw, "llmgateway-providers", "deepseek", "arcee"];
  const tryProvider = (p) => {
    const models = DATA?.[p]?.models || {};
    const hit = Object.entries(models).find(([id, m]) => id === base || clean(id) === base || clean(m?.id) === base);
    if (!hit) return null;
    const c = hit[1]?.cost || {};
    const input = Number(c.input), output = Number(c.output ?? c.reasoning), cr = Number(c.cache_read ?? 0), cw = Number(c.cache_write ?? 0);
    if (!Number.isFinite(input) || !Number.isFinite(output)) return null;
    return { input, output, cache_read: Number.isFinite(cr) ? cr : 0, cache_write: Number.isFinite(cw) ? cw : 0, source: `models.dev/${p}`, verified: true };
  };
  for (const p of aliases) { const r = tryProvider(p); if (r) return r; }
  // Last resort: any provider with the exact basename and a numeric cost.
  for (const [p, info] of Object.entries(DATA || {})) {
    const r = tryProvider(p); if (r) return r;
  }
  return null;
}
export function priceSource() { return { file: FILE, updated: (() => { try { return fs.statSync(FILE).mtime.toISOString(); } catch { return null; } })() }; }
