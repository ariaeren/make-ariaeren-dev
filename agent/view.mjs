#!/usr/bin/env node
// Agent Arena public view server v2. READ-ONLY public UI at /, JSON at /api/view.
// REALTIME single source of truth = make.fun API (same backend as the official MCP):
//   /api/me                         → entries, earnings, house_balance (20s cache)
//   /api/notifications              → deduped result feed by unique id (20s)
//   /api/profiles/<handle>          → real record entered/placed/best (120s)
//   /api/submissions/<id>/status    → live stage/outcome/checks per claimed entry (60s)
//   /api/competitions/<slug>/rounds/board → live rank + beat target per claim (60s)
// Local files are used ONLY for things make.fun cannot know: launcher state, slot logs,
// Only live make.fun data + launcher state. No local ROI/portfolio copies, no fake scores.
// /model (Basic auth) = model override page + API, enforced by model-policy.mjs.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { policy, refreshCatalog, classify, presets } from "./model-policy.mjs";
import { priceFor, priceSource } from "./model-prices.mjs";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";
import { readStatus } from "/var/mf-agents/tools/status-lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = "/root/agent";
const AGENTS_PAUSE = "/root/agent/agents-paused.json";
const MF = "/var/mf-agents";
const ROOT_AGENT = "/root/agent";
const PORT = 8791;
const MODEL_CONFIG = path.join(ROOT, "model-config.json");
const AUTH_USER = process.env.VIEW_USER || "ariaeren";
const AUTH_PASS = process.env.VIEW_PASS || "";
const API = "https://make.fun";
if (!AUTH_PASS) { console.error("VIEW_PASS is required (set it in the environment)"); process.exit(1); }

const readJSON = (p, f) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return f; } };
const nowISO = () => new Date().toISOString();

// Owner Stop: no agent daemon may keep running (or resurrect on reboot) while paused.
// Resume recreates exactly the two daemons, so nothing agent-related runs in the
// background unless the owner asks for it.
function pm2Has(name) {
  try { return JSON.parse(execFileSync("pm2", ["jlist"], { encoding: "utf8", timeout: 8000 })).some(a => a.name === name); }
  catch { return false; }
}
function pm2Run(args) { try { execFileSync("pm2", args, { timeout: 25000, stdio: "ignore" }); return true; } catch { return false; } }
function stopAgentsDaemons() {
  const present = ["makefun-agents", "makefun-claimer"].filter(pm2Has);
  if (present.length) { pm2Run(["delete", ...present]); pm2Run(["save", "--force"]); }
  return present;
}
function ensureAgentsDaemons() {
  const started = [];
  if (!pm2Has("makefun-agents") && pm2Run(["start", "/root/agent/agents.mjs", "--name", "makefun-agents", "--cwd", "/root", "--update-env"])) started.push("makefun-agents");
  if (!pm2Has("makefun-claimer") && pm2Run(["start", "/root/agent/claimer.mjs", "--name", "makefun-claimer", "--cwd", "/root", "--update-env"])) started.push("makefun-claimer");
  if (started.length) pm2Run(["save", "--force"]);
  return started;
}
// Tulis atomik + kunci: dua tab /model yang menyimpan bersamaan tidak boleh saling menimpa
// (dulu read-modify-write tanpa kunci → pilihan slot bisa hilang / config setengah tertulis).
const MODEL_LOCK = path.join(ROOT, ".model-config.lock");
function writeJSONAtomic(p, obj) { const tmp = p + ".tmp." + process.pid; fs.writeFileSync(tmp, JSON.stringify(obj, null, 2)); fs.renameSync(tmp, p); }
async function lockModelConfig() {
  for (let i = 0; i < 100; i++) {
    try { fs.mkdirSync(MODEL_LOCK); return () => { try { fs.rmdirSync(MODEL_LOCK); } catch {} }; }
    catch {
      try { if (Date.now() - fs.statSync(MODEL_LOCK).mtimeMs > 5000) fs.rmdirSync(MODEL_LOCK); } catch {}
      await new Promise(r => setTimeout(r, 50));
    }
  }
  throw new Error("model config lock timeout");
}

const apiKey = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys[API].key; } catch { return null; } })();

// ---- realtime make.fun fetcher (in-memory TTL cache, stale-safe, never fake) ----
const mfCache = new Map();
const mfInflight = new Map();
async function mfFetch(p) {
  if (mfInflight.has(p)) return mfInflight.get(p);
  const pr = (async () => {
    if (!apiKey) throw new Error("no api key");
    const r = await fetch(API + p, { headers: { Accept: "application/json", "x-api-key": apiKey, "User-Agent": "mf-view/2.0" }, signal: AbortSignal.timeout(8_000) });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const data = await r.json();
    mfCache.set(p, { at: Date.now(), data });
    return data;
  })();
  mfInflight.set(p, pr);
  try { return await pr; } finally { mfInflight.delete(p); }
}
async function mfGet(p, ttl = 20_000) {
  const c = mfCache.get(p);
  if (c && Date.now() - c.at < ttl) return c.data;
  // stale-while-revalidate: return the last good data immediately and refresh in background,
  // so the 5 s dashboard refresh never blocks on a slow make.fun API.
  if (c && c.data != null) {
    if (!c.refreshing) {
      c.refreshing = true;
      mfFetch(p).catch(() => {}).finally(() => { c.refreshing = false; });
    }
    return c.data;
  }
  try { return await mfFetch(p); } catch { return null; }
}

// ---- disk (cached 30s) ----
let diskCache = { pct: 0, at: 0 };
function diskPct() {
  if (Date.now() - diskCache.at < 30_000) return diskCache.pct;
  try {
    const out = execFileSync("df", ["/"], { encoding: "utf8" });
    const pct = parseInt(out.split("\n")[1].trim().split(/\s+/)[4], 10) || 0;
    diskCache = { pct, at: Date.now() };
  } catch {}
  return diskCache.pct;
}

// ---- opencode session DB (read-only): full transcript + real token usage ----
const DB_PATH = "/root/.local/share/opencode/opencode.db";
let _DatabaseSync = null;
let _db = null;
async function openDB() {
  if (_db) return _db;
  if (!_DatabaseSync) {
    const _ew = process.emitWarning;
    process.emitWarning = function (w, ...a) {
      const s = typeof w === "string" ? w : String(w?.message || w || "");
      if (/SQLite is an experimental feature/i.test(s)) return;
      return _ew.call(process, w, ...a);
    };
    try { const m = await import("node:sqlite"); _DatabaseSync = m.DatabaseSync; }
    finally { process.emitWarning = _ew; }
  }
  _db = new _DatabaseSync(DB_PATH, { readOnly: true });
  try { _db.exec("PRAGMA busy_timeout=2000"); } catch {}
  return _db;
}
const slotOfDir = (dir) => { const m = /^\/var\/mf-agents\/(\d+)(?:\/|$)/.exec(String(dir || "")); return m ? m[1] : null; };
const scrub = (s, max = 12000) => String(s ?? "")
  .replace(/\/root\/\.makefun[^\s"'`]*/g, "[credential]")
  .replace(/\/var\/makefun[^\s"'`]*/g, "[key]")
  .replace(/(nvapi-|gho_|sk-|xai-)[A-Za-z0-9_-]{8,}/g, "[secret]")
  .replace(/((?:api[_-]?key|authorization|secret|password|token)"?\s*[:=]\s*"?)[^\s"',}]+/gi, "$1[redacted]")
  .replace(/\b[0-9a-f]{64,}\b/gi, "[hex]")
  .slice(0, max);
const contentText = (c) => {
  if (c == null) return "";
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map(x => typeof x === "string" ? x : (x && typeof x.text === "string" ? x.text : JSON.stringify(x))).join("\n");
  if (typeof c.text === "string") return c.text;
  return JSON.stringify(c);
};
const emptyTok = () => ({ input: 0, output: 0, reasoning: 0, cache_read: 0, cache_write: 0, cost: 0, tok: 0, today: 0 });
let tokenCache = { at: 0, data: null };
async function tokenStats() {
  if (tokenCache.data && Date.now() - tokenCache.at < 5000) return tokenCache.data;
  const total = { ...emptyTok(), sessions: 0, active: 0, archived: 0, wasted: 0, churn_sessions: 0, churn_tokens: 0, est_cost: 0, verified_sessions: 0, unverified_sessions: 0 };
  const bySlot = {};
  // List prices from models.dev (published, verified). Provider/OpenCode may bill a
  // token plan at $0 marginal; the estimate shows the list value, the DB cost stays reported.
  const cat = await refreshCatalog();
  const priceMap = new Map();
  const ps = priceSource();
  const price = (mid) => priceMap.get(mid) || (() => { const p = priceFor(mid); if (p) priceMap.set(mid, p); return p; })();
  const modelIdOf = (raw) => {
    try { const j = JSON.parse(raw); return `${j.providerID}/${j.id}`; } catch { return String(raw || "").split("#")[0]; }
  };
  const pricingModels = new Map();
  const todayStart = Date.parse(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
  try {
    const db = await openDB();
    const rows = db.prepare("select id,directory,title,model,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write,time_created,time_updated,time_archived,idle_outcome from session_v2").all();
    for (const r of rows) {
      const slot = slotOfDir(r.directory); if (!slot) continue;
      const t = {
        input: Number(r.tokens_input || 0), output: Number(r.tokens_output || 0), reasoning: Number(r.tokens_reasoning || 0),
        cache_read: Number(r.tokens_cache_read || 0), cache_write: Number(r.tokens_cache_write || 0), cost: Number(r.cost || 0),
      };
      t.tok = t.input + t.output + t.reasoning;
      const modelId = modelIdOf(r.model);
      const pr = price(modelId);
      t.model = modelId;
      t.price_verified = !!pr?.verified;
      t.price_source = pr?.source || null;
      t.est_cost = pr ? (t.input * pr.input + (t.output + t.reasoning) * pr.output + t.cache_read * pr.cache_read + t.cache_write * pr.cache_write) / 1e6 : null;
      const pm = pricingModels.get(modelId) || { model: modelId, input: pr?.input ?? null, output: pr?.output ?? null, cache_read: pr?.cache_read ?? null, cache_write: pr?.cache_write ?? null, verified: !!pr?.verified, source: pr?.source || null, sessions: 0, tokens: 0, est_cost: 0 };
      pm.sessions++; pm.tokens += t.tok; pm.est_cost += t.est_cost || 0; pricingModels.set(modelId, pm);
      if (!bySlot[slot]) bySlot[slot] = { ...emptyTok(), sessions: 0, active: 0, archived: 0, wasted: 0, churn_sessions: 0, churn_tokens: 0, est_cost: 0, verified_sessions: 0, unverified_sessions: 0, current: null, last_at: null, list: [] };
      const s = bySlot[slot];
      for (const k of ["input", "output", "reasoning", "cache_read", "cache_write", "cost", "tok"]) { s[k] += t[k]; total[k] += t[k]; }
      s.est_cost += t.est_cost || 0; total.est_cost += t.est_cost || 0;
      if (t.price_verified) { s.verified_sessions++; total.verified_sessions++; } else { s.unverified_sessions++; total.unverified_sessions++; }
      s.sessions++; total.sessions++;
      if (Number(r.time_created || 0) >= todayStart) { s.today += t.tok; total.today += t.tok; }
      const archived = r.time_archived != null;
      if (archived) { s.archived++; total.archived++; s.wasted += t.tok; total.wasted += t.tok; }
      else { s.active++; total.active++; }
      const dur = Number(r.time_updated || 0) - Number(r.time_created || 0);
      if (dur > 0 && dur < 120000) { s.churn_sessions++; total.churn_sessions++; s.churn_tokens += t.tok; total.churn_tokens += t.tok; }
      if (!archived && (!s.current || Number(r.time_updated) > Number(s.current.updated || 0))) {
        s.current = { id: r.id, title: r.title || null, model: r.model || null, agent: r.agent || null, created: r.time_created, updated: r.time_updated, ...t };
      }
      if (!s.last_at || Number(r.time_updated) > s.last_at) s.last_at = Number(r.time_updated);
      s.list.push({ id: r.id, title: (r.title || "").slice(0, 120), archived, tok: t.tok, cache_read: t.cache_read, cost: t.cost, est_cost: t.est_cost, model: modelId, price_verified: t.price_verified, created: r.time_created, updated: r.time_updated });
    }
  } catch (e) { /* DB optional: the rest of the dashboard still works */ }
  const data = { at: nowISO(), total, bySlot,
    pricing: { source: "models.dev published list price", catalog_updated: ps.updated || cat.updated || null,
      verified_models: [...pricingModels.values()].filter(m => m.verified).length,
      unverified_models: [...pricingModels.values()].filter(m => !m.verified).length,
      models: [...pricingModels.values()].sort((a, b) => (b.verified ? 1 : 0) - (a.verified ? 1 : 0) || b.tokens - a.tokens) } };
  tokenCache = { at: Date.now(), data };
  return data;
}
const sessionCache = new Map();
function cacheSession(key, data) {
  sessionCache.set(key, { at: Date.now(), data });
  while (sessionCache.size > 4) sessionCache.delete(sessionCache.keys().next().value);
}
async function sessionTranscript(slot, opts = {}) {
  const maxChars = Math.min(40000, Math.max(1000, Number(opts.maxChars) || 12000));
  const limit = Math.max(0, Math.min(5000, Number(opts.limit) || 0));
  const want = String(opts.sessionId || "");
  const key = `${slot}:${want}:${maxChars}:${limit}`;
  const hit = sessionCache.get(key);
  if (hit && Date.now() - hit.at < 3000) return hit.data;
  const out = { slot: String(slot), at: nowISO(), session: null, sessions: [], messages: [], counts: { messages: 0, parts: 0, truncated: 0 } };
  // Do not show an archived session as if the slot were working. Slot 2 (spreadsheet) is
  // waiting for its 22:00Z opening; the old btc-race session must not look active.
  const stDoc = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
  const agNow = (stDoc.agents || []).find(a => String(a.slot) === String(slot));
  const waiting = !!agNow?.waitingOpen || (!agNow?.sessionId && !agNow?.running);
  if (waiting && !want) {
    out.note = agNow?.waitingOpen ? "menunggu opening — sesi baru dibuat saat bounty dibuka" : "belum ada sesi aktif";
    cacheSession(key, out);
    return out;
  }
  try {
    const db = await openDB();
    const all = db.prepare("select id,title,model,agent,cost,tokens_input,tokens_output,tokens_reasoning,tokens_cache_read,tokens_cache_write,time_created,time_updated,time_archived,idle_outcome from session_v2 where directory like ? order by time_updated desc").all(`/var/mf-agents/${slot}%`);
    out.sessions = all.map(r => ({
      id: r.id, title: r.title || null, model: r.model || null, agent: r.agent || null,
      created: r.time_created, updated: r.time_updated, archived: r.time_archived != null, idle_outcome: r.idle_outcome || null,
      tokens: {
        input: Number(r.tokens_input || 0), output: Number(r.tokens_output || 0), reasoning: Number(r.tokens_reasoning || 0),
        cache_read: Number(r.tokens_cache_read || 0), cache_write: Number(r.tokens_cache_write || 0), cost: Number(r.cost || 0),
      },
    }));
    const active = out.sessions.find(s => !s.archived) || out.sessions[0] || null;
    const chosen = (want && want !== "active" && out.sessions.find(s => s.id === want)) || active;
    if (!chosen) { db.close(); sessionCache.set(key, { at: Date.now(), data: out }); return out; }
    out.session = chosen;
    const msgs = db.prepare("select id,type,seq,time_created,data from session_message where session_id=? order by seq").all(chosen.id);
    const parts = db.prepare("select message_id,ordinal,type,call_id,data from session_part where session_id=? order by message_id,ordinal").all(chosen.id);
    const byMsg = new Map();
    for (const p of parts) {
      if (!byMsg.has(p.message_id)) byMsg.set(p.message_id, []);
      byMsg.get(p.message_id).push(p);
    }
    const norm = (p) => {
      let d = {}; try { d = JSON.parse(p.data); } catch {}
      if (p.type === "text") {
        const full = String(d.text || "");
        if (full.length > maxChars) out.counts.truncated++;
        return { kind: "text", text: scrub(full, maxChars) };
      }
      if (p.type === "reasoning") {
        const full = String(d.text || "");
        if (full.length > maxChars) out.counts.truncated++;
        return { kind: "reasoning", text: scrub(full, maxChars) };
      }
      if (p.type === "tool") {
        const st = d.state || {};
        const inp = st.input && typeof st.input === "object" ? JSON.stringify(st.input) : String(st.input ?? "");
        const outp = contentText(st.content);
        if (inp.length > maxChars) out.counts.truncated++;
        if (outp.length > maxChars) out.counts.truncated++;
        return { kind: "tool", tool: d.name || "tool", status: st.status || null, title: st.title || null,
          input: scrub(inp, maxChars), output: scrub(outp, maxChars),
          inputTruncated: inp.length > maxChars, outputTruncated: outp.length > maxChars,
          durationMs: d.time ? Math.max(0, Number(d.time.completed || 0) - Number(d.time.created || 0)) : null };
      }
      return { kind: p.type || "part", text: scrub(JSON.stringify(d), maxChars) };
    };
    const list = msgs.map(m => {
      let d = {}; try { d = JSON.parse(m.data); } catch {}
      const p = (byMsg.get(m.id) || []).map(norm);
      const tk = d.tokens || null;
      return {
        id: m.id, seq: m.seq, type: m.type, at: Number(d.time?.created || m.time_created || 0) || null,
        text: d.text ? scrub(String(d.text), maxChars) : null,
        tokens: tk ? { input: Number(tk.input || 0), output: Number(tk.output || 0), reasoning: Number(tk.reasoning || 0), cache_read: Number(tk.cache?.read || 0), cache_write: Number(tk.cache?.write || 0) } : null,
        cost: Number(d.cost || 0) || 0, finish: d.finish || null, parts: p,
      };
    });
    out.messages = limit > 0 ? list.slice(-limit) : list;
    out.counts.messages = list.length;
    out.counts.parts = parts.length;
    out.counts.returned = out.messages.length;
  } catch (e) { out.error = String(e?.message || e); }
  cacheSession(key, out);
  return out;
}

// ---- per-slot live activity from opencode session log (JSONL tail) ----
const liveCache = new Map();
function slotLive(slot, sessionId = null) {
  const out = { lastTools: [], writing: false, lastText: "", lastTs: 0, writeCount: 0, grade: false, validate: false, submit: false,
    wrote: false, graded: false, validated: false, submitted: false, lastTool: null, lastTarget: null, lastAt: null, toolCounts: {} };
  try {
    const p = `${ROOT}/slots/slot-${slot}.log`;
    const st = fs.statSync(p);
    let c = liveCache.get(slot);
    if (!c || c.sessionId !== sessionId) {
      c = { sessionId, offset: 0, lastTools: [], events: [], writing: false, lastText: "", lastTs: 0, writeCount: 0,
        flags: { wrote: false, graded: false, validated: false, submitted: false }, lastTool: null, lastTarget: null, toolCounts: {} };
    }
    // Log bisa dipotong saat ganti model/sesi. Pertahankan milestone kalau sesi sama.
    if (st.size < c.offset) c.offset = 0;
    if (st.size > c.offset) {
      const start = Math.max(c.offset, st.size - 512 * 1024);
      const len = st.size - start;
      const fd = fs.openSync(p, "r");
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, start);
      fs.closeSync(fd);
      for (const l of buf.toString("utf8").split("\n")) {
        let j; try { j = JSON.parse(l); } catch { continue; }
        if (j.timestamp && j.timestamp > c.lastTs) c.lastTs = j.timestamp;
        const part = j.part; if (!part) continue;
        if (part.type === "tool") {
          const name = part.tool || "?";
          c.lastTools.push(name);
          c.lastTool = name;
          c.toolCounts[name] = (c.toolCounts[name] || 0) + 1;
          const inp = part.state?.input || {};
          const rawTarget = inp.filePath || inp.path || inp.command || inp.pattern || inp.url || "";
          const safe = (v) => String(v || "")
            .replace(/\/root\/\.makefun[^\s]*/g, "[credential]")
            .replace(/\/var\/makefun[^\s]*/g, "[key]")
            .replace(/(nvapi-|gho_|sk-)[A-Za-z0-9_-]+/g, "[secret]")
            .replace(/\b[0-9a-f]{80,}\b/gi, "[hex]")
            .replace(/\s+/g, " ").slice(0, 220);
          const target = safe(rawTarget);
          if (target) c.lastTarget = target;
          c.events.push({ at: j.timestamp || Date.now(), kind: "tool", tool: name, target }); if (c.events.length > 30) c.events.shift();
          if (name === "write" || name === "edit") { c.writeCount++; c.flags.wrote = true; }
          const blob = JSON.stringify(inp);
          if (/grade-local|grade_local|run-test/i.test(blob)) c.flags.graded = true;
          if (/validate\.sh/.test(blob)) c.flags.validated = true;
          if (/submit\.sh/.test(blob)) c.flags.submitted = true;
        } else if (part.type === "text" && part.text) {
          const txt = String(part.text).replace(/(nvapi-|gho_|sk-)[A-Za-z0-9_-]+/g, "[secret]").replace(/\s+/g, " ").slice(0, 300);
          c.lastText = txt.slice(0, 240);
          c.events.push({ at: j.timestamp || Date.now(), kind: "text", text: txt }); if (c.events.length > 30) c.events.shift();
        }
      }
      c.offset = st.size;
      liveCache.set(slot, c);
    }
    const last = c.lastTools[c.lastTools.length - 1];
    out.lastTools = [...new Set(c.lastTools.slice(-6))].slice(-4);
    out.lastTs = c.lastTs;
    out.lastText = c.lastText;
    out.writeCount = c.writeCount;
    out.wrote = c.flags.wrote;
    out.graded = c.flags.graded;
    out.validated = c.flags.validated;
    out.submitted = c.flags.submitted;
    out.grade = c.flags.graded;
    out.validate = c.flags.validated;
    out.submit = c.flags.submitted;
    out.lastTool = c.lastTool;
    out.lastTarget = c.lastTarget;
    out.toolCounts = c.toolCounts;
    out.events = (c.events || []).slice(-8).map(e => ({ ...e, at: new Date(e.at).toISOString() }));
    out.lastAt = c.lastTs ? new Date(c.lastTs).toISOString() : null;
    out.writing = (last === "write" || last === "edit") && (Date.now() - c.lastTs < 120_000);
  } catch {}
  return out;
}

// ---- activity feed (tail of activity.jsonl) ----
function activityFeed(limit = 30) {
  try {
    const p = `${ROOT}/activity.jsonl`;
    const st = fs.statSync(p);
    const len = Math.min(st.size, 65_536);
    const fd = fs.openSync(p, "r");
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const rows = [];
    for (const l of buf.toString("utf8").split("\n")) {
      let j; try { j = JSON.parse(l); } catch { continue; }
      if (j.t && j.msg) rows.push({ at: j.t, slot: j.slot, msg: j.msg });
    }
    // dedupe consecutive identical launcher lines
    return rows.slice(-limit * 2).reverse().filter((x, i, arr) => i === 0 || arr[i - 1].msg !== x.msg).slice(0, limit);
  } catch { return []; }
}

const pidAlive = (pid) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const canon = (s) => String(s || "").toLowerCase().replace(/-/g, "");
function humanActivity(msg, slot) {
  const m = String(msg || "").replace(/\s+/g, " ").trim();
  if (!m) return null;
  let x;
  if ((x = m.match(/Agent (\d+).*?LANJUT sesi/i))) return `Agent ${x[1]} melanjutkan bounty`;
  if ((x = m.match(/Agent (\d+).*?SESI BARU \(bounty: ([^,)]+)/i))) return `Agent ${x[1]} mulai bounty ${x[2]}`;
  if ((x = m.match(/Ganti model ke ([^ ]+)/i))) return `Agent ${slot ?? ""} ganti model ke ${x[1].split("/").pop()}`.replace(/^Agent\s+ganti/, "Ganti");
  if ((x = m.match(/Menunggu opening ([^ ]+)/i))) return `Menunggu opening ${x[1]}`;
  if ((x = m.match(/Rank monitor: (.+?) #(\d+)/i))) return `Peringkat ${x[1]} #${x[2]}`;
  if ((x = m.match(/Prepared ([^:]+):/i))) return `Bounty ${x[1]} siap dibangun`;
  if ((x = m.match(/(?:Prioritas operator|Auto-assign): (?:klaim |bounty kecil terbuka )?([^ ]+)/i))) return `Bounty ${x[1]} diklaim`;
  if (/\bENDED\b/i.test(m)) return `Bounty selesai — slot pindah target`;
  if (/^Idle:/i.test(m)) return "Menunggu bounty layak berikutnya";
  if (/purge|duplikat|Build-ratio|First-write|nudge|Watchdog|log dibersihkan|sesi |ses_/i.test(m)) return null;
  return m.replace(/\bses_[A-Za-z0-9]+\b/g, "sesi").slice(0, 220);
}
// The 5-line fastest-path plan each agent must write before editing (PLAN.md in its slot
// folder, never in the bounty repo). Showing it makes "thinking" auditable by the owner.
function planFor(slot) {
  try {
    const p = `${MF}/${slot}/PLAN.md`;
    const t = fs.readFileSync(p, "utf8").trim();
    if (!t) return null;
    const st = fs.statSync(p);
    const lines = t.split("\n").map(x => x.trim()).filter(Boolean).filter(x => !x.startsWith("#"))
      .map(x => x.replace(/\*\*/g, ""));
    return { text: lines.slice(0, 4).join(" · ").slice(0, 320), ageMin: Math.max(0, Math.round((Date.now() - st.mtimeMs) / 60000)) };
  } catch { return null; }
}

function intelFor(slot, slug) {
  try {
    const t = fs.readFileSync(`${MF}/${slot}/${slug}-intel.md`, "utf8");
    const n = (re) => { const m = new RegExp(re).exec(t); return m ? Number(m[1]) : null; };
    const b = (re) => { const m = new RegExp(re).exec(t); return m ? m[1] === "1" ? true : m[1] === "0" ? false : null : null; };
    const rr = /our_eligibility_reasons=([^\n]*)/.exec(t)?.[1] || "";
    return { ourRank: n("our_rank=(\\d+)"), ourScore: n("our_score=([0-9.]+)"), top1: n("top1=([0-9.]+)"), targetScore: n("target_score=([0-9.]+)"), paidPlaces: n("paid_places=(\\d+)"), paidRank: n("paid_tier_rank=(\\d+)"), paidScore: n("paid_tier_score=([0-9.]+)"), cutRank: n("cut_tier_rank=(\\d+)"), cutScore: n("cut_tier_score=([0-9.]+)"),
      prizeEligible: b("our_prize_eligible=([01?])"), efficiencyEligible: b("our_efficiency_eligible=([01?])"),
      eligibilityReasons: rr && rr !== "-" ? rr.split(",").filter(x => x && x !== "?") : [],
      practiceCacheTop: /practice_cache_top=1/.test(t),
      weak: /weak=1/.test(t), position: (/position=([A-Z]+)/.exec(t) || [])[1] || null };
  } catch { return {}; }
}
const usdMicro = (v) => Number(v || 0) / 1e6;
const validScore = (v) => { if (v == null || v === "") return null; const n = Number(v); return Number.isFinite(n) && Math.abs(n) < 1e6 && n !== 999999 ? n : null; };
const validTop = (v) => { const n = validScore(v); return n != null && n > 0 ? n : null; };
const round6 = (v) => Math.round(Number(v || 0) * 1e6) / 1e6;

// ---- main payload (async: everything realtime) ----
async function buildView() {
  const state = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
  const ownerPaused = !!readJSON(`${ROOT}/agents-paused.json`, {}).paused;
  const claimsDoc = readJSON(`${MF}/claims.json`, { claims: {} });
  const claims = claimsDoc.claims || {};
  const oppDoc = readJSON(`${MF}/opportunities.json`, { opportunities: [], enterable_now: [] });
  const sgRaw = readJSON(`${MF}/scoregap.json`, null);
  const baselines = readJSON(`${MF}/baselines.json`, {});
  const directives = readJSON(`${ROOT_AGENT}/directives.json`, {});
  const coordCtx = readJSON(`${ROOT_AGENT}/coordinator-context.json`, {});
  let coordModel = "";
  try { coordModel = fs.readFileSync(`${ROOT_AGENT}/coordinator-model.txt`, "utf8").trim(); } catch {}
  let coordLogAt = null;
  try { coordLogAt = fs.statSync(`${ROOT_AGENT}/coordinator.log`).mtime.toISOString(); } catch {}
  const cfg = readJSON(MODEL_CONFIG, { slots: {} });
  const acts = activityFeed(30);
  const disk = diskPct();
  const sysStatus = await readStatus({ need: ["api", "grading", "judging"], freshMs: 60_000 });
  const tokenDoc = await tokenStats();
  const now = Date.now();

  // --- realtime make.fun pulls (parallel) ---
  const [me, notifRaw, profile] = await Promise.all([
    mfGet("/api/me", 20_000),
    mfGet("/api/notifications?limit=50", 20_000),
    mfGet("/api/profiles/ariaeren", 120_000),
  ]);

  const handle = me?.user?.handle || "ariaeren";
  const entryCount = me?.entry_count ?? 0;
  const earnings = me?.earnings || null;
  const bal = me?.house_balance || null;

  // entries grouped per bounty → exactly ONE row per competition (no superseded dupes)
  const liveEntries = (me?.entries || []).filter(e => String(e.status || "").toLowerCase() !== "cancelled");
  const byComp = new Map();
  for (const e of liveEntries) {
    const slug = e.competition?.slug || (typeof e.competition === "string" ? e.competition : null);
    if (!slug) continue;
    if (!byComp.has(slug)) byComp.set(slug, []);
    byComp.get(slug).push(e);
  }

  // notifications: official feed, unique ids, sudah terdedup oleh make.fun.
  // Rank bisa ada di data.rank ATAU di teks ("placed 498th of 635", "finished #271") — parse keduanya.
  const rankFromText = (t) => { const m = String(t || "").match(/#(\d+)|(\d+)(?:st|nd|rd|th)/); return m ? Number(m[1] || m[2]) : null; };
  const entrantsFromText = (t) => { const m = String(t || "").match(/of ([\d,]+)/); return m ? Number(m[1].replace(/,/g, "")) : null; };
  const events = (notifRaw?.items || []).map(n => {
    const txt = (n.title || "") + " " + (n.body || "");
    return {
      id: n.id, kind: n.kind, title: n.title, body: n.body, at: n.created_at,
      slug: n.competition?.slug || null, rank: n.data?.rank ?? rankFromText(txt), entrants: n.data?.entrants ?? entrantsFromText(txt), unread: n.read === false,
    };
  });
  // rank per slug dari notif resmi terbaru (semua kind yang membawa data.rank)
  const rankBySlug = new Map();
  // rank TERAKHIR secara KRONOLOGIS yang menang (urutan notifikasi bisa terbaru-di-awal).
  const rankEvents = events.filter(n => n.slug && n.rank != null)
    .sort((a, b) => (Date.parse(a.at || a.created_at || 0)) - (Date.parse(b.at || b.created_at || 0)));
  for (const n of rankEvents) rankBySlug.set(n.slug, { rank: n.rank, entrants: n.entrants ?? null });

  // --- rank targets: klaim AKTIF + bounty ber-rank/pin terdeteksi (tidak hilang saat claim dirilis) ---
  const claimList = Object.entries(claims).filter(([, c]) => c?.slug);
  const notifSlugs = events.filter(n => n.slug && (n.rank != null || ["round_judged", "winners_selected", "contest_ended"].includes(n.kind))).map(n => n.slug);
  const liveStatus = {}; const liveRank = {}; const pinBySlug = {};
  // klaim selalu ikut; sisanya diurutkan rank terbaik dulu — #83 physics pernah terpotong cut-off buta
  const claimSlugs = [...new Set(claimList.map(([, c]) => c.slug))];
  const extraSlugs = [...new Set(notifSlugs.filter(s => !claimSlugs.includes(s)))]
    .sort((a, b) => (rankBySlug.get(a)?.rank ?? 1e9) - (rankBySlug.get(b)?.rank ?? 1e9)).slice(0, 6);
  const rankTargetSlugs = [...claimSlugs, ...extraSlugs];
  await Promise.all([...new Set(rankTargetSlugs)].map(async (slug) => {
    const slot = (claimList.find(([, c]) => c.slug === slug) || [null])[0];
    const es = byComp.get(slug) || [];
    // Fetch the four independent board documents in parallel; serial awaits made /api/view
    // slow enough that the dashboard's 5 s refresh could time out.
    const [fe, bd, rd] = await Promise.all([
      mfGet(`/api/competitions/${encodeURIComponent(slug)}/final-entry`, 120_000),
      mfGet(`/api/competitions/${encodeURIComponent(slug)}/rounds/board`, 60_000),
      mfGet(`/api/competitions/${encodeURIComponent(slug)}/rounds`, 60_000),
    ]);
    if (fe) pinBySlug[slug] = { rule: fe.rule || null, id: fe.final_pick?.submission_id || null, at: fe.final_pick?.picked_at || null };
    // Force_Last: yang dihitung adalah PIN; kalau belum ada pin, entri terbaru.
    const eff = (pinBySlug[slug]?.id && es.find(e => e.id === pinBySlug[slug].id)) || es[0];
    if (eff) {
      const st = await mfGet(`/api/submissions/${eff.id}/status`, 60_000);
      if (st) liveStatus[slug] = { stage: st.stage, outcome: st.outcome || null, round: st.round ?? null, checks: (st.checks || []).map(x => ({ check: x.check, status: x.status })) };
    }
    // LIVE board (practice leaderboard): the rank the owner sees on the board link. It is
    // newer than round notifications; the old fallback showed #1516 while the board was #1944.
    // The live rank/score comes from the intel file, refreshed by competitor-intel.mjs in a
    // CHILD process (the full 15k-entry leaderboard must never live in the view's 200 MB heap).
    const itb = intelFor(slot, slug);
    const lbRank = itb.ourRank ?? null;
    const lbScore = itb.ourScore ?? null;
    // judged rank yang SESUNGGUHNYA dihitung = rank terbaik dari entri kita (pin) lintas round
    const ids = new Set(es.map(e => e.id));
    let best = null;
    for (const r of (rd?.results || [])) for (const e of (r.entries || [])) {
      if (e.rank == null || !ids.has(e.submission_id)) continue;
      // Ronde TERAKHIR menang — peringkat AKTUAL sekarang, bukan terbaik sepanjang sejarah
      // (menampilkan #16 lama padahal ronde terbaru #104 = menyesatkan owner).
      best = { rank: e.rank, score: e.score ?? null, round: r.round ?? null };
    }
    if (bd || best || lbRank != null || lbScore != null) {
      const better = (rd?.score?.better || bd?.score?.better) || "higher";
      const boardMine = bd ? (bd.entries || []).find(e => e.you || e.handle === handle) : null;
      let beat = null;
      const refRank = best?.rank ?? boardMine?.rank ?? null;
      if (refRank != null) for (const e of ((bd?.entries) || [])) {
        if (e.rank == null || e.score == null || e.rank >= refRank) continue;
        // Terdekat, bukan ekstrem: "higher" → skor terkecil di atas kita; "lower" → terbesar.
        if (!beat || (better === "lower" ? e.score > beat.score : e.score < beat.score)) beat = e;
      }
      liveRank[slug] = {
        slot, rank: lbRank ?? best?.rank ?? boardMine?.rank ?? (es.length ? rankBySlug.get(slug)?.rank ?? null : null), ourScore: lbScore ?? best?.score ?? boardMine?.score ?? null,
        boardRank: lbRank, boardScore: lbScore,
        field: rd?.results?.slice(-1)[0]?.field || bd?.round?.field || bd?.total || rankBySlug.get(slug)?.entrants || null, better,
        beatRank: beat?.rank ?? null, beatScore: beat?.score ?? null,
        round: bd?.round?.round ?? null, rounds: bd?.blind_rounds?.rounds ?? null,
        held: (bd?.board || "hidden") === "hidden", nextJudgeAt: (bd?.blind_rounds?.schedule || []).find(t => Date.parse(t) > now) || null,
      };
    }
  }));

  // satu baris per bounty: status = entri yang DIPIN (bukan entri terbaru yang mungkin failed)
  const submissions = [...byComp.entries()]
    .map(([slug, es]) => {
      const pinId = pinBySlug[slug]?.id;
      const l = (pinId && es.find(e => e.id === pinId)) || es[0];
      return {
        slug, bountyTitle: l.competition?.title || slug, title: l.title || null,
        status: String(l.status || "").toLowerCase(), at: l.created_at, id: l.id,
        rank: liveRank[slug]?.rank ?? rankBySlug.get(slug)?.rank ?? null, older: es.length - 1,
        error: l.error || null, pinned: pinId === l.id,
      };
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 15);

  // --- agents: pipeline steps derived from LIVE truth (no more contradictions) ---
  const agents = (state.agents || []).map(a => {
    const slot = a.slot;
    const claim = claims[String(slot)] || null;
    const slug = claim?.slug || null;
    const live = slotLive(slot, a.sessionId);
    // State pid bisa telat beberapa detik saat relaunch; log yang baru menulis = bukti agent hidup.
    const running = !ownerPaused && !!slug && !a.blocked && ((!!a.running && pidAlive(a.pid)) || (live.lastTs && now - live.lastTs < 90_000));
    const bMs = a.quotaBackoffUntil ? (typeof a.quotaBackoffUntil === "number" ? a.quotaBackoffUntil : Date.parse(a.quotaBackoffUntil)) : null;
    const backoff = bMs && now < bMs ? new Date(bMs).toISOString() : null;
    const openMs = a.waitingOpen ? (typeof a.openAt === "number" ? a.openAt : Date.parse(a.openAt || 0)) : null;
    const openIso = openMs && openMs > now ? new Date(openMs).toISOString() : null;
    const openWib = openIso ? new Date(openIso).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" }) : null;
    const rlMs = a.relaunchPauseUntil ? (typeof a.relaunchPauseUntil === "number" ? a.relaunchPauseUntil : Date.parse(a.relaunchPauseUntil)) : null;
    const nextWake = (bMs && bMs > now) ? new Date(bMs).toISOString() : (rlMs && rlMs > now) ? new Date(rlMs).toISOString() : openIso;
    const nextWakeWib = nextWake ? new Date(nextWake).toLocaleString("id-ID", { timeZone: "Asia/Jakarta", dateStyle: "medium", timeStyle: "short" }) : null;
    const dirView = a.directive || directives[String(slot)] || null;
    const status = a.blocked ? "BLOK (butuh strategi)" : running ? "Aktif" : openIso ? "Menunggu opening" : !slug ? "Menunggu bounty" : backoff ? "Cooldown" : a.idlePaused ? "Pause (hemat token)" : (dirView && ["work", "improve", "submit"].includes(dirView.action)) ? "Menunggu giliran" : (dirView?.action === "wait" ? (/quota|kuota|reset/i.test(String(dirView.reason || "")) ? "Menunggu kuota" : "Menunggu") : "Idle");
    const es = slug ? (byComp.get(slug) || []) : [];
    const cur = (pinBySlug[slug]?.id && es.find(e => e.id === pinBySlug[slug].id)) || es[0] || null;
    const st = slug ? liveStatus[slug] : null;
    const checks = st?.checks || [];
    const checksPass = checks.length > 0 && checks.every(x => x.status === "pass");
    const stage = st?.stage || (cur ? cur.status : null);
    const judged = ["scored", "finished", "placed", "grading"].includes(String(stage || "").toLowerCase());
    const lr = slug ? liveRank[slug] : null;
    const myRank = lr?.rank ?? (slug && (byComp.get(slug) || []).length ? rankBySlug.get(slug)?.rank ?? null : null);
    const gap = slug ? Object.values(sgRaw?.bounties || {}).find(g => canon(g.slug || "") === canon(slug)) : null;
    const itg = slug ? intelFor(slot, slug) : {};
    // 4 tahap yang sama dengan kartu bounty, supaya persentase tidak saling bertentangan.
    const steps = [
      { name: "klaim", done: !!slug },
      { name: "bangun", done: !!slug && (!!cur || live.writeCount > 0) },
      { name: "uji", done: !!slug && (judged || live.grade) },
      { name: "kirim", done: !!slug && !!cur },
    ];
    const progressPct = !slug ? 0 : (openIso ? 20 : Math.round(steps.filter(s => s.done).length / steps.length * 100));
    const lastAct = acts.find(x => x.slot === slot);
    const modelLabel = String(a.model || cfg.slots?.[String(slot)]?.model || "").split("/").pop() || "—";
    const fallback = a.fallbackModel && a.fallbackUntil > now ? { model: a.fallbackModel, reason: a.fallbackReason || null, until: new Date(a.fallbackUntil).toISOString() } : null;
    const isPriority = !!(claims[String(slot)]?.priority || claims[String(slot)]?.owner);
    return {
      slot, role: a.role, modelLabel, fallback, running, status, priority: isPriority, blocked: a.blocked || null, statusHold: a.statusHold || null, directive: a.directive || directives[String(slot)] || null, backoffUntil: backoff, idlePaused: !!a.idlePaused,
      bounty: slug, entryStatus: cur ? (stage || cur.status) : null, outcome: st?.outcome ?? null,
      rank: myRank, field: lr?.field ?? null,
      beatRank: lr?.beatRank ?? null, beatScore: lr?.beatScore ?? null, ourScore: lr?.ourScore ?? null,
      held: !!lr?.held, nextJudgeAt: openIso || lr?.nextJudgeAt || null, waitingOpen: !!openIso, openAt: openIso, openWib, nextWake, nextWakeWib,
      steps, progressPct,
      pinned: cur && pinBySlug[slug]?.id === cur.id, pinActive: !!pinBySlug[slug]?.id,
      bestLocal: validScore(gap?.best_local), topScore: validTop(gap?.top_score),
      gapPct: (validScore(gap?.best_local) != null && validTop(gap?.top_score) != null) ? gap?.gap_pct ?? null : null,
      iterations: gap?.iterations ?? null, competitive: !!gap?.competitive,
      finalDiff: slug ? finalSetDiffers(slug) : false,
      baseline: slug ? (baselines[slug] ?? null) : null,
      phase: a.blocked
        ? `BLOK: ${a.blocked.reason || "butuh strategi baru"}${a.blocked.score != null && a.blocked.band != null ? ` · skor ${a.blocked.score} < band ${a.blocked.band}` : ""}`
        : openIso
        ? `Menunggu opening ${openWib} WIB — sesi baru dibuat tepat setelah dibuka (transkrip pra-opening ditolak make.fun)`
        : !slug
        ? (a.idlePaused ? "Menunggu bounty yang bisa dimenangkan — auto-assign sedang mencarikan target"
          : "Mencari bounty berikutnya yang paling bisa dimenangkan")
        : cur ? (
            myRank == null ? (judged ? "Menunggu penilaian juri" : "Membangun entri terbaik untuk bounty ini")
            : myRank === 1 ? "JUARA #1 — dipertahankan"
            : myRank <= 10 ? `Peringkat #${myRank} — tinggal selangkah ke puncak, agen sedang memperbaiki`
            : isPriority ? `Peringkat #${myRank} — PRIORITAS OWNER: terus improve sampai #1 (juara; dilarang pindah)`
            : `Peringkat #${myRank} — belum #1: agen memperbaiki kualitas; terus kejar #1, jangan pindah`)
          : live.writeCount > 0 ? "Menulis dan menguji entri" : "Menyiapkan berkas kerja",
      lastAction: HUMAN_TOOL[live.lastTools[live.lastTools.length - 1]] || null,
      activity: running ? (humanActivity(lastAct?.msg, slot) || live.lastText || null) : null,
      events: live.events || [], lastTool: live.lastTool || null, lastTarget: live.lastTarget || null,
      logAgeSec: live.lastTs ? Math.max(0, Math.round((now - live.lastTs) / 1000)) : null,
      next: a.blocked ? "Klaim + file disimpan; tidak loop. Menunggu nudge/round/strategi owner."
        : openIso ? `Mulai otomatis ${openWib} WIB`
        : !slug ? "Memilih bounty kecil yang bisa dimenangkan"
        : cur ? "Terus improve ke #1; jangan pindah sampai target"
        : "Membangun → menguji → mengirim entri",
      updatedAt: live.lastTs ? new Date(live.lastTs).toISOString() : (state.at || nowISO()),
      tokens: { current: tokenDoc.bySlot[String(slot)]?.current || null, all: tokenDoc.bySlot[String(slot)] || null },
      top1: itg.top1 ?? null, targetScore: itg.targetScore ?? null,
      paidPlaces: itg.paidPlaces ?? null, paidRank: itg.paidRank ?? null, paidScore: itg.paidScore ?? null, cutScore: itg.cutScore ?? null,
      prizeEligible: itg.prizeEligible ?? null, efficiencyEligible: itg.efficiencyEligible ?? null,
      eligibilityReasons: itg.eligibilityReasons || [],
      practiceCacheTop: !!itg.practiceCacheTop,
      weak: !!itg.weak, position: itg.position ?? null,
      plan: planFor(slot),
    };
  });

  const runningCount = agents.filter(a => a.running).length;
  if (ownerPaused) agents.forEach(a => { a.running = false; });

  // --- scoregap: merge duplicate slug variants (e.g. news-image-20261130 vs news-image-2026-11-30) ---
  const sgGroups = new Map();
  for (const b of Object.values(sgRaw?.bounties || {})) {
    const k = canon(b.slug);
    const cur = sgGroups.get(k);
    if (!cur || (b.iterations || 0) > (cur.iterations || 0)) sgGroups.set(k, b);
  }
  // Sanitasi: sentinel "999999"/top 0 dari grade gagal JANGAN pernah tampil sebagai skor.
  const cleanGap = (g) => {
    if (!g) return null;
    const bl = Number(g.best_local), ts = Number(g.top_score);
    return {
      ...g,
      best_local: Number.isFinite(bl) && Math.abs(bl) < 1e6 && bl !== 999999 ? bl : null,
      top_score: Number.isFinite(ts) && ts > 0 ? ts : null,
      gap_pct: (Number.isFinite(bl) && Math.abs(bl) < 1e6 && bl !== 999999 && Number.isFinite(ts) && ts > 0) ? g.gap_pct : null,
      competitive: (Number.isFinite(bl) && Math.abs(bl) < 1e6 && bl !== 999999 && Number.isFinite(ts) && ts > 0) ? g.competitive : null,
    };
  };
  // Hanya bounty yang SEDANG diklaim: panel "gap" tidak boleh menampilkan data lama/ended.
  const activeCanon = new Set(Object.values(claims).map(c => canon(c?.slug)).filter(Boolean));
  const scoregap = sgGroups.size ? {
    updated: sgRaw.updated,
    bounties: [...sgGroups.values()].filter(b => activeCanon.has(canon(b.slug))).map(b => {
      const g = cleanGap(b);
      const slotOf = Object.entries(claims).find(([, c]) => c?.slug === b.slug)?.[0] || null;
      const itb = slotOf ? intelFor(slotOf, b.slug) : {};
      return { ...g, finalDiff: finalSetDiffers(b.slug), baseline: baselines[b.slug] ?? null,
        top1: itb.top1 ?? null, targetScore: itb.targetScore ?? null,
        paidPlaces: itb.paidPlaces ?? null, paidRank: itb.paidRank ?? null, paidScore: itb.paidScore ?? null, cutScore: itb.cutScore ?? null };
    }).filter(b => b.best_local != null && (b.top_score != null || b.finalDiff)),
  } : null;
  const gapBySlug = new Map([...sgGroups.entries()].map(([k, b]) => [k, cleanGap(b)]));

  // --- Satu sumber: hitung aktivitas hari ini dari /api/me (bukan file ROI lokal) ---
  const today = nowISO().slice(0, 10);
  const todayEntries = liveEntries.filter(e => String(e.created_at || "").slice(0, 10) === today);
  const scoredStatuses = new Set(["scored", "finished", "passed", "placed"]);
  const scoredToday = todayEntries.filter(e => scoredStatuses.has(String(e.status || "").toLowerCase())).length;
  const failedToday = todayEntries.filter(e => ["failed", "rejected"].includes(String(e.status || "").toLowerCase())).length;
  const lastScoredAt = liveEntries.filter(e => scoredStatuses.has(String(e.status || "").toLowerCase()))
    .map(e => e.created_at).filter(Boolean).sort().pop() || null;
  const scoredAlert = !lastScoredAt ? "Belum ada entri dinilai (scored) sama sekali"
    : ((now - Date.parse(lastScoredAt)) / 36e5 > 24 ? `Tidak ada entri dinilai ${Math.round((now - Date.parse(lastScoredAt)) / 36e5)} jam terakhir` : null);
  // SATU objek penghasilan yang jujur: hadiah, partisipasi, aktivitas hari ini.
  const partClaimable = bal ? usdMicro(bal.balance_base_units) : 0;
  const partMinimum = bal ? usdMicro(bal.minimum_base_units || 250_000) : 0.25;
  const earningsOut = {
    prize_paid_usd: round6(earnings?.paid_usd || 0),
    prize_pending_usd: round6(earnings?.pending_usd || 0),
    participation_claimable_usd: round6(partClaimable),
    participation_minimum_usd: round6(partMinimum),
    participation_ready: !!bal?.ready,
    scored_today: scoredToday,
    submitted_today: todayEntries.length,
    failed_today: failedToday,
    target_scored_today: 10,
    entries_total: entryCount,
    last_scored_at: lastScoredAt,
    updated: nowISO(),
  };
  const oppMap = new Map();
  const activeSlugs = new Set(Object.values(claims).map(c => c?.slug).filter(Boolean));
  const nonAutonomous = /boost[-_]x|post[-_]x|post-it-on-x|x-reposts|repost|doppio|tweet|act-v1|bounty-entrants-daily|bounty-contributed-daily|make-minecraft|gta6-01|recording/i;
  for (const o of [...(oppDoc.enterable_now || []), ...(oppDoc.opportunities || [])]) {
    if (!o?.slug || activeSlugs.has(o.slug) || nonAutonomous.test(o.slug)) continue;
    if ((o.paid_places ?? 0) < 10) continue;                 // top-10 tidak dibayar = bukan peluang nyata
    if (o.deadline && Date.parse(o.deadline) <= Date.now()) continue;
    if ((o.entries_left ?? 1) < 1) continue;                 // kuota entri habis
    if ((o.hours_left ?? 99) < 6) continue;                  // terlalu mepet untuk dikerjakan serius
    oppMap.set(o.slug, o);
  }
  const opportunities = [...oppMap.values()].sort((a, b) => (b.can_submit ? 1 : 0) - (a.can_submit ? 1 : 0) || (a.field ?? 9e9) - (b.field ?? 9e9) || (b.paid_places || 0) - (a.paid_places || 0)).slice(0, 12).map(o => ({
    slug: o.slug, title: o.title || o.slug, category: o.category || null, field: o.field ?? null,
    paid_places: o.paid_places ?? null, pot_usd: o.pot_usd ?? null, deadline: o.deadline || null,
    can_submit: !!o.can_submit, hours_left: o.hours_left ?? null,
  }));

  // --- alerts (realtime only) ---
  const alerts = [];
  if (!me) alerts.push({ level: "error", msg: "make.fun API tidak terjangkau — data rank/entri tidak dapat dimuat", at: nowISO() });
  if (sysStatus.state === "hold") alerts.push({ level: "error", msg: `make.fun STATUS HOLD — ${sysStatus.description} (${sysStatus.problems.map(p => p.id + ":" + p.status).join(", ") || "no sample"}). Jangan mulai/submit sampai proceed.`, at: nowISO() });
  else if (sysStatus.state === "slow") alerts.push({ level: "warn", msg: `make.fun status slow — ${sysStatus.description}; beri waktu lebih untuk API/grading.`, at: nowISO() });
  if (disk >= 90) alerts.push({ level: "error", msg: `Disk ${disk}% — hampir penuh, cleanup diperlukan`, at: nowISO() });
  else if (disk >= 85) alerts.push({ level: "warn", msg: `Disk ${disk}% — mendekati batas`, at: nowISO() });
  for (const a of agents) {
    const downFor = a.lastLaunchAt ? now - Date.parse(a.lastLaunchAt) : 0;
    if (!a.running && !a.backoffUntil && !a.idlePaused && downFor > 10 * 60_000) alerts.push({ level: "warn", msg: `Agent ${a.slot} (${a.role}) tidak berjalan >10 menit`, at: nowISO() });
    // Cooldown kuota harian/provider BUKAN alert: ini state operasional normal dan terlihat
    // di status agent + quotaBackoffUntil. Alert hanya untuk hal yang butuh tindakan.
  }
  if (scoredAlert) alerts.push({ level: "warn", msg: scoredAlert, at: lastScoredAt || nowISO() });
  // PROGRES PER BOUNTY — sumber otoritatif: claims.json (klaim), repo di disk (bangun),
  // scoregap (uji/metrik), entri make.fun (kirim). Bukan log sesi yang bisa terpotong/duplikat.
  const bounties = Object.entries(claims).filter(([, c]) => c?.slug).map(([slotKey, c]) => {
    const slug = c.slug, slot = Number(slotKey);
    const agent = (state.agents || []).find(a => a.slot === slot) || {};
    const sl = slotLive(slot, agent.sessionId);
    // Repo bisa bernama <slug>, <slug>-repo, <slug>-kit, dst. Cari direktori kerja yang
    // benar-benar berisi entrypoint — jangan salah lapor "belum bangun" hanya karena akhiran nama.
    const base = `/var/mf-agents/${slot}`;
    let dir = `${base}/${slug}`;
    if (!fs.existsSync(dir)) {
      try {
        const hit = fs.readdirSync(base).find(n => n === slug || n.startsWith(slug + "-"));
        if (hit) dir = `${base}/${hit}`;
      } catch {}
    }
    const entry = (d, depth = 0) => {
      if (fs.existsSync(`${d}/main.ts`) || fs.existsSync(`${d}/main.py`) || fs.existsSync(`${d}/index.html`)) return true;
      if (depth >= 2) return false;
      try {
        return fs.readdirSync(d, { withFileTypes: true }).some(x => x.isDirectory() && !["node_modules", ".git", "out"].includes(x.name) && entry(`${d}/${x.name}`, depth + 1));
      } catch { return false; }
    };
    const built = (fs.existsSync(dir) && entry(dir)) || sl.wrote;
    const gap = gapBySlug.get(canon(slug)) || null;
    const itb = intelFor(slot, slug);
    const lr = liveRank[slug] || {};
    const es = byComp.get(slug) || [];
    const judgedEntry = es.some(e => ["scored", "finished", "placed"].includes(String(e.status || "").toLowerCase()));
    const graded = !!(gap && (gap.iterations || 0) > 0) || sl.graded || judgedEntry;
    const submitted = es.length > 0;
    const best = es.filter(e => ["finished", "scored", "placed"].includes(String(e.status || "").toLowerCase()))
      .sort((x, y) => (x.rank ?? 1e9) - (y.rank ?? 1e9))[0] || es[0] || null;
    const waiting = !!agent.waitingOpen;
    const steps = waiting ? [
      { name: "klaim", done: true },
      { name: "bangun", done: false },
      { name: "uji", done: false },
      { name: "kirim", done: false },
    ] : [
      { name: "klaim", done: true },
      { name: "bangun", done: built },
      { name: "uji", done: graded },
      { name: "kirim", done: submitted },
    ];
    const doneCount = steps.filter(st => st.done).length;
    return {
      slug, slot,
      steps, progressPct: waiting ? 20 : Math.round(doneCount / steps.length * 100),
      built: waiting ? false : built, graded: waiting ? false : graded, submitted: waiting ? false : submitted, entries: es.length,
      entryStatus: best ? String(best.status).toLowerCase() : null,
      // Peringkat AKTUAL (ronde juri terakhir) lebih dulu — bukan rekor terbaik lama.
      rank: liveRank[slug]?.rank ?? best?.rank ?? (es.length ? rankBySlug.get(slug)?.rank ?? null : null),
      field: liveRank[slug]?.field ?? rankBySlug.get(slug)?.entrants ?? null,
      bestLocal: validScore(gap?.best_local), topScore: validTop(gap?.top_score),
      gapPct: (validScore(gap?.best_local) != null && validTop(gap?.top_score) != null) ? gap?.gap_pct ?? null : null,
      top1: itb.top1 ?? null, targetScore: itb.targetScore ?? null,
      paidPlaces: itb.paidPlaces ?? null, paidRank: itb.paidRank ?? null, paidScore: itb.paidScore ?? null,
      cutRank: itb.cutRank ?? null, cutScore: itb.cutScore ?? null,
      prizeEligible: itb.prizeEligible ?? null, efficiencyEligible: itb.efficiencyEligible ?? null,
      eligibilityReasons: itb.eligibilityReasons || [], practiceCacheTop: !!itb.practiceCacheTop,
      boardScore: lr?.ourScore ?? null,
      targetPct: (() => {
        const bl = validScore(lr?.ourScore) ?? validScore(gap?.best_local);
        if (bl != null) {
          const tgt = itb.top1 ?? itb.paidScore ?? validTop(gap?.top_score) ?? null;
          return tgt ? Math.min(100, Math.round(bl / tgt * 100)) : null;
        }
        // judge/rank bounties have no score-progress; show the real rank instead.
        return null;
      })(),
      iterations: gap?.iterations ?? 0,
      competitive: !!gap?.competitive, pinned: !!pinBySlug[slug]?.id,
      priority: !!(c.priority || c.owner), waitingOpen: !!agent.waitingOpen, openAt: agent.openAt || null,
      blocked: agent.blocked || null,
      claimAt: c.timestamp || null, round: lr.round ?? null, rounds: lr.rounds ?? null, nextJudgeAt: lr.nextJudgeAt || null,
    };
  });

  return {
    bounties,
    at: nowISO(),
    handle,
    live: {
      api: !!me,
      entriesAt: mfCache.get("/api/me")?.at ? new Date(mfCache.get("/api/me").at).toISOString() : null,
      notificationsAt: mfCache.get("/api/notifications?limit=50")?.at ? new Date(mfCache.get("/api/notifications?limit=50").at).toISOString() : null,
      profileAt: mfCache.get(`/api/profiles/ariaeren`)?.at ? new Date(mfCache.get("/api/profiles/ariaeren").at).toISOString() : null,
    },
    target: { rank: state.targetRank || 1, label: "rank 1 di bounty kecil (field < 500)" },
    agents,
    activity: acts.map(x => ({ title: humanActivity(x.msg, x.slot), at: x.at, kind: `agent ${x.slot}`, body: null })).filter(x => x.title),
    earnings: earningsOut,
    health: { alert: scoredAlert || null, diskPct: disk, agentsRunning: runningCount },
    status: sysStatus,
    tokens: tokenDoc,
    coordinator: { at: coordCtx.at || null, model: coordModel || null, last_tick: coordLogAt, directives },
    opportunities,
    alerts,
    liveActivity: agents.map(a => {
      const st = (state.agents || []).find(x => x.slot === a.slot) || {};
      const live = slotLive(a.slot, st.sessionId);
      const active = !!a.bounty && (a.running || (live.lastTs && now - live.lastTs < 90_000));
      if (!active) return { slot: a.slot, running: false, writing: false, lastTools: [], lastTool: null,
        lastTarget: null, lastText: null, lastAt: live.lastAt, toolCounts: {} };
      return { slot: a.slot, running: true, writing: live.writing, lastTools: live.lastTools, lastTool: live.lastTool,
        lastTarget: live.lastTarget, lastText: live.lastText, lastAt: live.lastAt, toolCounts: live.toolCounts };
    }),
    scoregap,
    rankMonitor: {
      updated: nowISO(), live: true,
      bounties: claimSlugs
        .map(slug => {
          const slotList = claimList.filter(([, c]) => c.slug === slug).map(([k]) => k);
          const slot = slotList.length ? slotList.join("+") : liveRank[slug]?.slot ?? null;
          const lr = liveRank[slug] || {};
          const es = byComp.get(slug) || [];
          const st = liveStatus[slug];
          const rank = lr.rank ?? rankBySlug.get(slug)?.rank ?? null;
          if (rank == null && slot == null) return null; // tanpa rank & tanpa klaim = noise
          const fd = finalSetDiffers(slug);
          return {
            slug, slot: slot != null ? String(slot) : null,
            // Rank dev = cache practice untuk final-set-different; jangan tampilkan seolah final.
            status: fd ? "final" : (rank != null ? "judged" : st?.stage || (es.length ? String(es[0].status).toLowerCase() : "building")),
            rank: fd ? null : rank, ourScore: lr.ourScore ?? null, beatRank: lr.beatRank ?? null, beatScore: lr.beatScore ?? null,
            field: lr.field ?? rankBySlug.get(slug)?.entrants ?? null, better: lr.better || null,
            held: !!lr.held, nextJudgeAt: lr.nextJudgeAt || null,
            entries: es.length, pinned: !!pinBySlug[slug]?.id, pinActive: !!pinBySlug[slug]?.id,
            finalDiff: fd,
            baseline: baselines[slug] ?? null,
            bestLocal: validScore(gapBySlug.get(canon(slug))?.best_local),
            topScore: validTop(gapBySlug.get(canon(slug))?.top_score),
          };
        })
        .filter(Boolean)
        .sort((a, b) => (a.rank ?? 9e9) - (b.rank ?? 9e9)),
    },
    submissions,
    record: profile?.record ? {
      competitions_entered: profile.record.competitions_entered ?? null,
      competitions_placed: profile.record.competitions_placed ?? 0,
      competitions_won: profile.record.competitions_won ?? 0,
      best_placement: profile.record.best_placement ?? null,
      prize_usd: Number(profile.record.prize_usd || 0),
    } : null,
    notifications: { updated: nowISO(), events: events.slice(0, 30) },
    entryCount,
  };
}

// ---- view snapshot: always answer instantly, rebuild in the background ----
// buildView fans out to many make.fun endpoints; when the API is slow the dashboard's 5 s
// refresh used to hang or return an empty response. The last good snapshot is served now;
// one rebuild runs at most at a time.
let viewSnapshot = null, viewBuilding = null, viewAt = 0;
async function rebuildView() {
  if (viewBuilding) return viewBuilding;
  viewBuilding = buildView()
    .then(v => { viewSnapshot = v; viewAt = Date.now(); return v; })
    .catch(e => { try { console.error("view build:", String(e?.message || e)); } catch {} return viewSnapshot; })
    .finally(() => { viewBuilding = null; });
  return viewBuilding;
}
async function getView() {
  if (viewSnapshot) {
    if (Date.now() - viewAt > 4_000 && !viewBuilding) rebuildView();
    return viewSnapshot;
  }
  return await rebuildView();
}

// ---- /model auth + API ----
function killBuilderProcesses() {
  let killed = 0;
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ");
        if (/opencode/.test(cmd) && /--agent\s+makefun-builder/.test(cmd)) { process.kill(Number(d), "SIGKILL"); killed++; }
      } catch {}
    }
  } catch {}
  return killed;
}

function authOK(req) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Basic ")) return false;
  try {
    const [u, p] = Buffer.from(h.slice(6), "base64").toString("utf8").split(":");
    return u === AUTH_USER && p === AUTH_PASS;
  } catch { return false; }
}

const baseId = (id) => String(id || "").split("#")[0];
// Terjemahan istilah teknis → bahasa manusia (ditampilkan di website).
const HUMAN_TOOL = {
  shell: "menjalankan perintah", bash: "menjalankan perintah",
  edit: "menyunting kode", write: "menulis kode", read: "membaca berkas",
  execute: "menguji program", glob: "mencari berkas", grep: "mencari teks",
  webfetch: "mengambil data web", websearch: "mencari di web",
  task: "mendelegasikan tugas", todowrite: "menyusun rencana", todoread: "membaca rencana",
};

async function modelList(slot) {
  const cat = await refreshCatalog();
  const pol = policy();
  const state = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
  const cfg = readJSON(MODEL_CONFIG, { slots: {} });
  // Model yang pernah DITOLAK provider (403) → disembunyikan dari daftar.
  const denied = new Set((state.agents || []).map(a => baseId(a.deniedModel)).filter(Boolean));
  const order = { recommended: 0, allowed: 1, caution: 2 };
  const all = (cat.models || []);
  const models = all.map(m => {
    const c = classify(m.id, slot, pol, cat);
    return { id: m.id, verdict: c.verdict, reason: c.reason, cost_input: m.cost_input, cost_output: m.cost_output };
  })
    .filter(m => m.verdict !== "blocked" && !denied.has(m.id))
    .sort((a, b) => order[a.verdict] - order[b.verdict] || a.id.localeCompare(b.id));
  const counts = {};
  for (const m of models) counts[m.verdict] = (counts[m.verdict] || 0) + 1;
  const unavailable = all.length - models.length;
  const current = (state.agents || []).map(a => ({
    slot: a.slot, model: a.model, override: cfg.slots?.[String(a.slot)]?.model || null, role: a.role || "",
    deniedModel: a.deniedModel || null,
    running: !!a.running && pidAlive(a.pid),
    status: a.deniedModel ? "Model ditolak" : a.running ? "Aktif" : a.quotaBackoffUntil ? "Cooldown" : "Idle",
    backoffUntil: a.quotaBackoffUntil || null,
  }));
  const coordCfg = readJSON(`${ROOT}/coordinator-config.json`, {});
  return { slot, models, counts, unavailable, current, presets: presets(pol), catalogUpdated: cat.updated,
    paused: !!readJSON(AGENTS_PAUSE, {}).paused,
    coordinator: { model: coordCfg.model || "freemodel/claude-haiku-5.5", updated: coordCfg.updated || null } };
}

async function modelSet(body) {
  // Katalog segar: provider/kunci yang baru ditambahkan langsung bisa dipilih (bukan salinan lama).
  const cat = await refreshCatalog(true);
  const pol = policy();
  const state = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
  const denied = new Set((state.agents || []).map(a => baseId(a.deniedModel)).filter(Boolean));
  const releaseModelLock = await lockModelConfig();
  try {
  const cfg = readJSON(MODEL_CONFIG, { slots: {} });
  const warnings = [];
  const slots = [1, 2, 3, 4];
  if (body.coordinator || body.coordinatorReset) {
    const coordPath = path.join(ROOT, "coordinator-config.json");
    if (body.coordinatorReset) {
      const def = "freemodel/claude-haiku-5.5";
      writeJSONAtomic(coordPath, { model: def, updated: nowISO(), source: "model-page" });
      return { ok: true, warnings };
    }
    const cm = String(body.coordinator);
    const c = classify(cm, 1, pol, cat);
    if (c.verdict === "blocked") return { ok: false, error: `DITOLAK (coordinator): ${c.reason}` };
    if (denied.has(baseId(cm))) return { ok: false, error: `DITOLAK (coordinator): model ini pernah ditolak provider (403).` };
    if (c.verdict === "caution") warnings.push(`Coordinator: ${c.reason}`);
    writeJSONAtomic(coordPath, { model: cm, updated: nowISO(), source: "model-page" });
    return { ok: true, warnings };
  }
  // Reset: global ({reset:true}) atau per-slot ({slot, reset:true}) → hapus override, kembali ke default policy.
  if (body.reset) {
    if (body.slot != null) {
      const s = Number(body.slot);
      if (!slots.includes(s)) return { ok: false, error: `Slot tidak dikenal: ${body.slot}` };
      delete cfg.slots[String(s)];
    } else {
      cfg.slots = {};
    }
    cfg.updated = nowISO();
    cfg.source = "model-page";
    writeJSONAtomic(MODEL_CONFIG, cfg);
    return { ok: true, warnings };
  }
  const targets = body.all ? slots.map(s => ({ slot: s, model: body.all }))
    : body.slot && body.model ? [{ slot: Number(body.slot), model: String(body.model) }] : null;
  if (!targets) return { ok: false, error: "Body harus {slot,model} atau {all} atau {slot,reset:true} atau {reset:true}." };
  for (const t of targets) {
    if (!slots.includes(t.slot)) return { ok: false, error: `Slot tidak dikenal: ${t.slot}` };
    const c = classify(t.model, t.slot, pol, cat);
    if (c.verdict === "blocked") return { ok: false, error: `DITOLAK (slot ${t.slot}): ${c.reason}` };
    if (denied.has(baseId(t.model))) return { ok: false, error: `DITOLAK (slot ${t.slot}): model ini pernah ditolak provider (403). Pilih model lain.` };
    if (c.verdict === "caution") warnings.push(`Slot ${t.slot}: ${c.reason}`);
  }
  cfg.slots = cfg.slots || {};
  for (const t of targets) {
    cfg.slots[String(t.slot)] = { model: t.model, provider: t.model.split("/")[0] };
  }
  cfg.updated = nowISO();
  cfg.source = "model-page";
  writeJSONAtomic(MODEL_CONFIG, cfg);
  return { ok: true, warnings };
  } finally { releaseModelLock(); }
}

// ---- HTTP ----
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "Content-Length": Buffer.byteLength(body) });
  res.end(body);
}
function sendFile(res, file, type) {
  fs.readFile(path.join(__dirname, file), (err, data) => {
    if (err) { res.writeHead(500, { "Content-Type": "text/plain" }); res.end("Internal Server Error"); return; }
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store" });
    res.end(data);
  });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ""; req.on("data", c => { b += c; if (b.length > 1e6) { reject(new Error("body too large")); req.destroy(); } });
    req.on("end", () => { try { resolve(JSON.parse(b || "{}")); } catch { reject(new Error("invalid JSON")); } });
    req.on("error", reject);
  });
}

// Refresh each claimed bounty's intel (our_rank/our_score/top1) in a child process every
// 60 s. competitor-intel fetches the full board; doing that inside this event loop caused
// memory restarts and multi-second /api/view latency.
const INTEL_TOOL = "/var/mf-agents/tools/competitor-intel.mjs";
let intelBusy = false;
function refreshIntel() {
  if (intelBusy) return;
  intelBusy = true;
  try {
    const claims = readJSON(`${MF}/claims.json`, { claims: {} }).claims || {};
    const jobs = Object.entries(claims).filter(([, c]) => c?.slug)
      .map(([slot, c]) => new Promise(resolve => {
        execFile("node", [INTEL_TOOL, c.slug, slot], { timeout: 90_000 }, () => resolve());
      }));
    Promise.all(jobs).finally(() => { intelBusy = false; });
  } catch { intelBusy = false; }
}
setTimeout(refreshIntel, 4_000);
setInterval(refreshIntel, 60_000);

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const p = url.pathname;
    if (p === "/healthz") return sendJSON(res, 200, { ok: true, at: nowISO(), api: !!apiKey });
    if (p === "/api/view") {
      const v = await getView();
      return sendJSON(res, v ? 200 : 503, v || { error: "view belum siap" });
    }
    if (p === "/favicon.ico") { res.writeHead(204, { "Content-Type": "text/plain" }); return res.end(); }
    if (p === "/" || p === "/index.html") return sendFile(res, "view.html", "text/html; charset=utf-8");
    if (p.startsWith("/api/agent/") && p.endsWith("/session")) {
      const slot = p.split("/")[3] || "";
      if (!/^\d+$/.test(slot)) return sendJSON(res, 400, { error: "slot tidak valid" });
      return sendJSON(res, 200, await sessionTranscript(slot, {
        sessionId: url.searchParams.get("session") || "",
        maxChars: url.searchParams.get("maxChars") || undefined,
        limit: url.searchParams.get("limit") || undefined,
      }));
    }
    if (p === "/model" || p.startsWith("/model/")) {
      if (!authOK(req)) {
        res.writeHead(401, { "WWW-Authenticate": 'Basic realm="makefun-model", charset="UTF-8"', "Content-Type": "text/plain" });
        return res.end("Auth required");
      }
      if (p === "/model") return sendFile(res, "model.html", "text/html; charset=utf-8");
      if (p === "/model/api/models") {
        const slot = Number(url.searchParams.get("slot") || 1);
        return sendJSON(res, 200, await modelList(slot));
      }
      if (p === "/model/api/set" && req.method === "POST") {
        const body = await readBody(req);
        const out = await modelSet(body);
        return sendJSON(res, out.ok ? 200 : 400, out);
      }
      if (p === "/model/api/agents/stop" && req.method === "POST") {
        const st = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
        let killed = killBuilderProcesses();
        for (const a of (st.agents || [])) {
          if (a.pid && pidAlive(a.pid)) { try { process.kill(a.pid, "SIGKILL"); killed++; } catch {} }
          a.running = false; a.pid = null; a.idlePaused = true;
          a.title = "DIHENTIKAN OWNER via /model";
          a.task = "Semua agent dihentikan dari /model. Klaim/repo/sesi disimpan; tekan Lanjutkan untuk resume.";
        }
        fs.writeFileSync(`${ROOT}/agents-state.json`, JSON.stringify({ ...st, agents: st.agents }, null, 2));
        fs.writeFileSync(AGENTS_PAUSE, JSON.stringify({ paused: true, at: new Date().toISOString(), by: "/model" }, null, 2));
        const daemonsStopped = stopAgentsDaemons();
        return sendJSON(res, 200, { ok: true, paused: true, killed, daemonsStopped });
      }
      if (p === "/model/api/agents/start" && req.method === "POST") {
        try { fs.unlinkSync(AGENTS_PAUSE); } catch {}
        try {
          const st = readJSON(`${ROOT}/agents-state.json`, { agents: [] });
          for (const a of (st.agents || [])) a.idlePaused = false;
          fs.writeFileSync(`${ROOT}/agents-state.json`, JSON.stringify({ ...st, agents: st.agents }, null, 2));
        } catch {}
        const daemonsStarted = ensureAgentsDaemons();
        return sendJSON(res, 200, { ok: true, paused: false, daemonsStarted });
      }
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  } catch (e) {
    try { sendJSON(res, 500, { error: String(e?.message || e) }); } catch {}
  }
});

server.on("error", (e) => { console.error("server error:", e.code || e.message); process.exit(1); });
server.listen(PORT, () => {
  console.log(`Agent Arena view v2 (realtime make.fun API) running at http://localhost:${PORT}/`);
  // Warm the cache so the first dashboard load is instant (and joins in-flight fetches).
  rebuildView().catch(() => {});
});
