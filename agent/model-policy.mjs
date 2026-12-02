// Model policy classifier for /model page. Determines allowed/blocked/caution/recommended per slot.
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);

const POLICY_FILE = "/root/agent/model-policy.json";
const CATALOG_FILE = "/root/agent/model-catalog.json";
const OPENCODE = "/root/.opencode/bin/opencode";
const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const OC_CONFIG = "/root/.config/opencode/opencode.json";
const OC_AUTH = "/root/.local/share/opencode/auth.json";
function configSignature() {
  const sig = [];
  for (const p of [OC_CONFIG, OC_AUTH]) {
    try { const st = fs.statSync(p); sig.push(`${p}:${st.mtimeMs}:${st.size}`); } catch { sig.push(`${p}:missing`); }
  }
  return sig.join("|");
}
function configModels() {
  const cfg = readJSON(OC_CONFIG, {});
  const out = [];
  for (const [pid, prov] of Object.entries(cfg.provider || {})) {
    for (const [mid, m] of Object.entries(prov?.models || {})) {
      const lim = m?.limit || {};
      const cost = m?.cost || {};
      out.push({
        id: `${pid}/${mid}`, provider: pid, type: m?.type || "chat", name: m?.name || mid,
        tools: m?.tools !== false, input: m?.input || ["text"], output: m?.output || ["text"],
        context: lim.context ?? m?.context ?? null, output_limit: lim.output ?? null,
        cost_input: cost.input ?? m?.cost_input ?? 0, cost_output: cost.output ?? m?.cost_output ?? 0,
        cost_cache_read: cost.cache?.read ?? m?.cost_cache_read ?? 0, cost_cache_write: cost.cache?.write ?? m?.cost_cache_write ?? 0,
        status: m?.status || "active", enabled: m?.enabled !== false,
        variants: m?.variants ? Object.keys(m.variants) : (m?.variant ? [m.variant] : []),
      });
    }
  }
  return out;
}

export function policy() { return readJSON(POLICY_FILE, {}); }

// Katalog = daftar model yang BENAR-BENAR terpasang di OpenCode sekarang. TTL pendek (60 dtk)
// supaya provider/kunci yang baru ditambahkan (mis. nexrouter, alibaba-token-plan) langsung
// tampil di /model — bukan menunggu 30 menit dari salinan lama.
let inflight = null; // 4 slot dimuat paralel oleh /model — satu refresh saja, hasilnya dibagi.
export async function refreshCatalog(force = false, maxAgeMs = 60_000) {
  const cat = readJSON(CATALOG_FILE, null);
  const sig = configSignature();
  // A model/provider added via /connect changes opencode.json/auth.json. Refresh even
  // inside the TTL when that signature changes, so /model sees it automatically.
  if (!force && cat?.updated && cat?.config_sig === sig && Date.now() - Date.parse(cat.updated) < maxAgeMs) return cat;
  if (inflight) return inflight;
  inflight = (async () => {
  try {
    const { stdout } = await execFileAsync(OPENCODE, ["api", "GET", "/api/model"], { timeout: 30000, maxBuffer: 32 * 1024 * 1024 });
    const data = JSON.parse(stdout).data || [];
    const models = data.map(x => {
      const cap = x.capabilities || {}, lim = x.limit || {};
      const cost = Array.isArray(x.cost) ? (x.cost[0] || {}) : (x.cost || {});
      return {
        id: x.providerID + "/" + x.modelID, provider: x.providerID, type: x.type || "chat", name: x.name,
        tools: !!cap.tools, input: cap.input || [], output: cap.output || [],
        context: lim.context, output_limit: lim.output,
        cost_input: cost.input, cost_output: cost.output,
        cost_cache_read: cost.cache?.read ?? 0, cost_cache_write: cost.cache?.write ?? 0,
        status: x.status, enabled: x.enabled,
        variants: (x.variants || []).map(v => v.id),
      };
    });
    // MERGE config providers/models that the running OpenCode server has not reloaded yet.
    // A model added via /connect is written to opencode.json before the API sees it; showing
    // it here makes /model detect it automatically (even if the server is still old).
    const seen = new Set(models.map(m => m.id));
    for (const m of configModels()) if (!seen.has(m.id)) { models.push(m); seen.add(m.id); }
    const out = { updated: new Date().toISOString(), config_sig: configSignature(), models };
    fs.writeFileSync(CATALOG_FILE, JSON.stringify(out, null, 1));
    return out;
  } catch { return cat || { updated: null, models: [] }; }
  })().finally(() => { inflight = null; });
  return inflight;
}

const base = (id) => String(id || "").split("#")[0];

export function classify(model, slot, pol = policy(), cat = readJSON(CATALOG_FILE, { models: [] })) {
  const id = base(model);
  const m = (cat.models || []).find(x => x.id === id || x.id === model);
  const hb = pol.hard_block || {}, ca = pol.caution || {}, rec = pol.recommended || {};
  if ((hb.blocked_ids || []).some(b => base(b) === id)) return { verdict: "blocked", reason: "Terbukti ditolak provider untuk akun ini (403) — tidak tersedia.", model: id };
  if (m && (hb.blocked_providers || {})[m.provider]) return { verdict: "blocked", reason: (hb.blocked_providers || {})[m.provider], model: id };
  if (!m) return { verdict: "blocked", reason: "Model tidak dikenal di katalog OpenCode.", model: id };
  const name = (m.id + " " + (m.name || "")).toLowerCase();
  if (hb.non_chat && m.type !== "chat") return { verdict: "blocked", reason: `Bukan model chat (type=${m.type}) — tidak bisa membangun/mensubmit entri.`, model: id };
  if (hb.no_tools && !m.tools) return { verdict: "blocked", reason: "Tidak mendukung tool calls — agent tidak bisa menulis file/menjalankan kit/submit.", model: id };
  if (hb.deprecated && m.status === "deprecated") return { verdict: "blocked", reason: "Model deprecated.", model: id };
  if (hb.min_context && m.context != null && (m.context || 0) < hb.min_context) return { verdict: "blocked", reason: `Context ${m.context} < ${hb.min_context} — tidak muat untuk kit/rules/transkrip.`, model: id };
  for (const p of (hb.name_patterns || [])) if (name.includes(p)) return { verdict: "blocked", reason: `Model khusus (${p}) — safety/OCR/translate/embedding/media, bukan agent builder.`, model: id };

  const reasons = [];
  if (ca.min_context_recommended && (m.context || 0) < ca.min_context_recommended) reasons.push(`context ${m.context} kecil (<${ca.min_context_recommended})`);
  if (ca.beta_status && m.status === "beta") reasons.push("status beta");
  const s = String(slot);
  if (s === "1") {
    if (ca.rank1_min_context && (m.context || 0) < ca.rank1_min_context) reasons.push(`context < ${ca.rank1_min_context} untuk rank-1`);
    for (const p of (ca.tiny_for_rank1_patterns || [])) if (name.includes(p)) { reasons.push(`model kecil (${p}) kurang kuat untuk rank-1`); break; }
  } else {
    if (ca.daily_max_cost_input && (m.cost_input || 0) > ca.daily_max_cost_input) reasons.push(`biaya input $${m.cost_input}/1M mahal untuk harian`);
    if (ca.daily_max_cost_output && (m.cost_output || 0) > ca.daily_max_cost_output) reasons.push(`biaya output $${m.cost_output}/1M mahal untuk harian`);
  }
  const isRec = (rec[s] || []).some(r => base(r) === id);
  if (isRec) return { verdict: "recommended", reason: "Preset terbaik untuk slot ini.", model: id, meta: m };
  if (reasons.length) return { verdict: "caution", reason: reasons.join("; "), model: id, meta: m };
  return { verdict: "allowed", reason: "Boleh digunakan (chat, tools, context cukup).", model: id, meta: m };
}

export function presets(pol = policy()) { return pol.recommended || {}; }
