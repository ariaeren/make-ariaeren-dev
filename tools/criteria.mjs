#!/usr/bin/env node
// WIN FORMULA generator — data-driven, dari API resmi make.fun (bukan tebakan).
// Untuk tiap bounty menghasilkan /var/mf-agents/criteria/<slug>.{json,md}:
// kolom metrik peringkat + arah (asc/desc), syarat keras (checks), deliverables,
// medan/hadiah/deadline/jadwal blind round, dan top yang terlihat.
// Tujuan: agent baca SEKALI lalu optimasi terarah — tidak berputar-putar re-explore rules/leaderboard.
import fs from "node:fs";

const slug = process.argv[2];
if (!slug) { console.error("usage: criteria.mjs <slug>"); process.exit(1); }
const key = (() => { try { return JSON.parse(fs.readFileSync("/root/.makefun/credentials", "utf8")).keys["https://make.fun"].key; } catch { return null; } })();
if (!key) { console.error("no api key"); process.exit(1); }
const jget = async (p) => { try { const r = await fetch("https://make.fun" + p, { headers: { "x-api-key": key, Accept: "application/json" }, signal: AbortSignal.timeout(15000) }); return r.ok ? await r.json() : null; } catch { return null; } };

(async () => {
  const [c, lb, req, rd] = await Promise.all([
    jget(`/api/competitions/${slug}`),
    jget(`/api/competitions/${slug}/leaderboard?limit=12`),
    jget(`/api/competitions/${slug}/requirements`),
    jget(`/api/competitions/${slug}/rounds`),
  ]);
  if (!c) { console.error(`GAGAL: '${slug}' tidak ada di make.fun (404) — ghost bounty, JANGAN dikerjakan.`); process.exit(1); }

  const cols = (lb?.columns || []).map(x => ({ key: x.key, title: x.title, sort: x.sorting, index: x.index ?? null, precision: x.precision ?? null }));
  const top = (lb?.entries || []).slice(0, 12).map(e => ({ rank: e.rank, scores: e.scores ?? e.score ?? null, title: String(e.title || "").slice(0, 70), handle: e.handle || null }));
  const checks = (req?.checks || []).map(x => ({ check: x.check, title: x.title, phase: x.phase || null, desc: String(x.description || "").replace(/\s+/g, " ").slice(0, 160) }));
  const deliv = (req?.deliverables || []).map(x => ({ name: x.name, kind: x.kind, required: !!x.required }));
  const isRecording = deliv.some(d => /recording/i.test(String(d.name)));
  const field = c.submissionCount ?? lb?.total ?? null;
  // Hanya check yang benar-benar menggugurkan (status fail) + aturan kuota — bukan 50 baris info intake.
  const failing = checks.filter(x => String(x.status || "").toLowerCase() === "fail");
  const quotaRule = checks.find(x => /quota|max_per_day/i.test(x.check + " " + (x.title || "")));

  const primary = cols.filter(x => x.index === 0)[0] || cols[0];
  const formula = cols.length
    ? cols.map(x => `- ${x.title} → ${x.sort === "asc" ? "SERENDAH MUNGKIN" : "SEBESAR MUNGKIN"}${x.index === 0 ? "  ← PRIMARY (paling menentukan)" : ""}`).join("\n")
    : "- AI judge win rate (subyektif): maximize daya tarik/ kelengkapan vs deskripsi bounty; jaga 'Valid' tetap pass.";
  const hard = [...failing, ...(quotaRule ? [quotaRule] : [])].slice(0, 8)
    .map(x => `- [${x.phase || "check"}] ${x.title}: ${x.desc}`);

  const out = {
    slug, title: c.title, category: c.category, harness: req?.competition?.harness || null,
    field, paid_places: c.paidPlaces ?? null, pot_usd: c.potUsd ?? c.rewardAmount ?? null,
    prize_bands: c.prizeBands || null, deadline: c.deadline,
    columns: cols, top_visible: top, deliverables: deliv, hard_checks: checks,
    rounds_done: rd?.results?.length ?? 0, blind_schedule: (rd?.blind_rounds?.schedule || null),
    placements_held: rd?.placements_held ?? (lb?.metrics_withheld ?? null),
    recording_required: isRecording, at: new Date().toISOString(),
    description: String(c.description || "").slice(0, 12000),
  };
  fs.mkdirSync("/var/mf-agents/criteria", { recursive: true });
  fs.writeFileSync(`/var/mf-agents/criteria/${slug}.json`, JSON.stringify(out, null, 2));

  const md = `# WIN FORMULA — ${c.title}
Generated ${out.at} dari API resmi make.fun. BACA SEKALI — jangan re-fetch rules/leaderboard lagi.

## Metrik peringkat (HANYA ini yang menentukan posisimu)
${formula}
${primary ? `\nFokus optimasi: **${primary.title}** (${primary.sort === "asc" ? "turunkan" : "naikkan"}). Semua effort kode harus bergerak ke angka itu.` : ""}

## Syarat keras yang bisa menggugurkan
${hard.length ? hard.join("\n") : "- Semua checks intake standar; jaga entri tetap 'Valid'."}
${isRecording ? "\n⚠️ BOUNTY INI BUTUH RECORDING = lane manusia/Freebuff. Agent TIDAK BOLEH mengerjakan.\n" : ""}
## Deliverables wajib
${deliv.map(d => `- ${d.name}${d.required ? " (WAJIB)" : ""} [${d.kind}]`).join("\n")}

## Medan & waktu
field=${field} · dibayar=${out.paid_places} · pot=$${out.pot_usd} · deadline=${out.deadline}${out.placements_held ? " · placement disembunyikan sampai finalize" : ""}

## Top yang terlihat (bar yang harus dikalahkan)
${top.slice(0, 8).map(t => `#${t.rank} ${t.scores != null ? JSON.stringify(t.scores) : "(skor hidden)"} ${t.handle || ""} ${t.title}`).join("\n") || "- Board hidden — optimalkan metrik sekuat mungkin, naik saat tiap blind round."}

## Aturan main (kutipan brief resmi)
${out.description}

## Protokol anti-berputar (WAJIB)
1. Iterasi = ubah kode → grade lokal → **bandingkan dengan metrik PRIMARY di atas** → hanya submit kalau lebih baik dari best lokal-mu.
2. Commit yang sama dengan entri terakhir = nol informasi → submit.sh menolaknya.
3. Jangan re-explore: file ini = sumber kriteria. Boleh re-run criteria.mjs SEKALI per blind round baru.
4. Blind round dijadwalkan: ${JSON.stringify(out.blind_schedule || "n/a")} — versi terakhir yang kamu pin yang dihitung (Force_Last).
`;
  fs.writeFileSync(`/var/mf-agents/criteria/${slug}.md`, md);
  if (isRecording) { console.error(`REKAM: ${slug} butuh recording — bukan lane agent.`); }
  console.log(`OK: /var/mf-agents/criteria/${slug}.md · metrik=${cols.length} · checks=${checks.length} · field=${field} · recording=${isRecording}`);
})().catch(e => { console.error("ERR", String(e.message || e).slice(0, 120)); process.exit(1); });
