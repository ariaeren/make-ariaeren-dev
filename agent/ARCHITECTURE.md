# Agent Arena — arsitektur end-to-end (current, 2026-12-01)

Dokumen ini adalah sumber kebenaran arsitektur. Kalau kode dan dokumen berbeda, kode menang;
perbarui dokumen ini saat arsitektur berubah.

## 1. Proses yang berjalan (pm2)

| Proses | File | Tugas |
|---|---|---|
| `makefun-agents` | `/root/agent/agents.mjs` | Orkestrator: klaim, kuota, launch/nudge agen, watchdog, inject `THINK_FIRST` + direktif koordinator, refresh konteks, simpan state |
| `makefun-claimer` | `/root/agent/claimer.mjs` | Klaim/lepas bounty, verifikasi klaim, pilih target |
| `makefun-view` | `/root/agent/view.mjs` + `view.html` | Dashboard/API realtime (XP theme): rank, skor, plan, sesi, token, efisiensi; snapshot + cache |
| automation `makefun-coordinator-glm` | `coordinator-run.sh` + `coordinator.mjs` | Tick koordinator LLM: baca `coordinator-context.json`, tulis `directives.json` |
| automation `rank-monitor-top10` | `/root/agent/rank-monitor.mjs` | Rank/size/overtake monitor; nudge target konkret |
| automation `final-guard-finished` | `/root/agent/final-guard.mjs` | Lindungi pin final terbaik / owner pin |

## 2. Data bersama (blackboard)

| File | Isi |
|---|---|
| `/var/mf-agents/claims.json` | slot → bounty yang diklaim |
| `/root/agent/agents-state.json` | state per slot: running, pid, session, turns, blocked, directive |
| `/root/agent/directives.json` | direktif koordinator per slot (`source:"coordinator"`) |
| `/root/agent/coordinator-context.json` | snapshot lengkap untuk koordinator: status, slot, target, plan, eligibility, top techniques |
| `/var/mf-agents/scoregap.json` | hasil `grade-local` asli: skor, size, commit, band, `band_sizes`, source |
| `/root/agent/final-pins.json` | owner pin final (menang atas rank) |
| `/root/agent/rank-monitor.json` | rank/skor/size live per bounty |
| `/var/mf-agents/baselines.json` | house baseline per bounty |
| `/var/mf-agents/<slot>/<slug>-{map,lessons,skills,intel}.md` | konteks kerja agen |
| `/var/mf-agents/<slot>/PLAN.md` | rencana 5 baris + `ROUTE` audit (wajib sebelum edit) |
| `/root/agent/.nudge-queue.jsonl` | antrean nudge (dikirim sebagai run baru, bukan prompt tumpang-tindih) |

## 3. Alur satu bounty

1. **Pilih & klaim** — claimer/orkestrator memilih bounty (field kecil, paid, no human lane), menulis `claims.json`.
2. **Prepare** — `prepare-bounty.sh` menyiapkan repo + kit resmi; tidak ada sesi/transkrip sebelum opening.
3. **Launch** — `agents.mjs` memilih model, reuse sesi bounty yang sama, menulis prompt:
   - prosedur `makefun-builder` (system prompt),
   - `THINK_FIRST` (PLAN.md 5 baris; saturated → size/pack),
   - direktif koordinator aktif,
   - handoff + map/lessons/skills/intel.
4. **Kerja** — agen menulis `PLAN.md` (+ `ROUTE`), edit repo, commit, `grade.sh`.
5. **Grade** — `grade.sh` menjalankan grade-local resmi, menulis `scoregap.json` (skor, size, commit, `source=grade-local`, band, `band_sizes`). Grade di-lock (flock) dan `nice`.
6. **Gate submit** — `submit.sh` menjalankan berurutan:
   - quota-gate (harian/total/blind),
   - status make.fun (hold/unknown → tolak),
   - overfit-gate (cache practice/hardcode),
   - submit-gate: metadata API fail-closed, stale grade, regresi skor, band/ladder, **size cutoff live** untuk skor saturated, baseline, final-set-different,
   - duplicate-tree (tree file identik dengan entri terakhir → tolak),
   - anti-spin commit sama,
   - validate.sh (bundle + kit check + run-test dari `git archive HEAD`).
7. **Submit** — push GitHub, `makefun submit` via CLI, lalu auto-pin entri dengan commit yang di-grade.
8. **Setelah submit** — `final-guard` menjaga pin terbaik/owner pin; `rank-monitor` memberi alarm rank/size; `competitor-intel` menulis bar skor+size; `view` menampilkan semua.
9. **Lanjut** — target terminal #1; submit berikutnya hanya jika lebih baik (skor, lalu size), atau untuk kualifikasi yang sah. Hanya owner yang menghentikan bounty.

## 4. Gate & invariant penting

- **Target #1**, bukan paid/cut. Cut/paid hanya kualifikasi.
- **No weak/duplicate submit**: regresi skor ditolak; tree identik ditolak; size di atas paid cutoff ditolak; resubmit skor sama harus strictly smaller.
- **Score-saturated** (banyak entri skor maksimal): rank = **size**. Gate memakai **live paid cutoff** dari leaderboard, bukan `band_sizes` lama.
- **finalSetDiffers**: cache practice = 0 di final; teknik umum (EGTB/Texel, Kociemba, spec-faithful) yang dipakai. Top practice cache tidak dijadikan target.
- **Owner pin** menang atas rank; final-guard tidak menurunkan pin.
- **Efficiency badge**: `coverage_below_gate`/`partial_usage_lines`; bukan prize di bounty yang tidak punya `kind: efficiency`.
- **HOPELESS dilarang**; hanya owner yang mengakhiri bounty.
- **Rahasia**: keypair/credential tidak boleh dibaca/dicetak/ditulis ke transkrip.
- **Tidak ada auto-submit/cron** dari agen; submit hanya lewat `submit.sh`, satu per satu.

## 5. Toolchain

| Tool | Fungsi |
|---|---|
| `/var/mf-agents/tools/grade.sh` | grade-local resmi + lock + band/size |
| `/var/mf-agents/tools/submit.sh` | satu-satunya jalur submit + gate + pin |
| `/var/mf-agents/tools/submit-gate.mjs` | ladder/band/regresi/stale/size cutoff |
| `/var/mf-agents/tools/submit-rules.mjs` | aturan murni `saturatedSizeGate` (dites) |
| `/var/mf-agents/tools/duplicate-tree.mjs` | blokir tree file identik |
| `/var/mf-agents/tools/overfit-gate.mjs` | blokir cache/hardcode practice |
| `/var/mf-agents/tools/validate.sh` | bundle, kit check, run-test committed tree |
| `/var/mf-agents/tools/scoregap.mjs` | tulis skor/size/commit dari grade |
| `/var/mf-agents/tools/competitor-intel.mjs` | top/bar/gap + `our_size`/`paid_size`/`top1_size`/`score_saturated` |
| `/var/mf-agents/tools/size-rank.mjs` | prediksi rank untuk (score,size) + target size berikut |
| `/var/mf-agents/tools/pack/pack.mjs` | esbuild + terser + Brotli q11 + base64 → main.ts kecil |
| `/var/mf-agents/tools/entry-eligibility.mjs` | badge Ranked/Reward/Efficiency + fix |
| `/var/mf-agents/tools/{agent-context,skill-context,handoff,quota,status}.mjs` | konteks, playbook, handoff, kuota, status |

## 5b. Platform skill & akun (permanen)

- Setiap bounty baru: baca `https://make.fun/skill.md?ga=1652353030.1794835020.1796200140` sekali (platform loop: cari bounty terbuka → build → submit repo+transkrip → klaim USDC jika menang).
- Akun: **@ariaeren**, sudah terhubung lewat API key tersimpan (`/root/.makefun/credentials`). Tidak perlu login ulang/approval link selama `/api/me` mengembalikan user `ariaeren`. Jangan pernah mencetak/menyalin credential.
- Orkestrator yang mengklaim/menyiapkan bounty; agen membangun; `claimer` menangani klaim USDC setelah hasil/place.
- Jika ada hambatan keras: agen menyelesaikannya sendiri dulu (tool/docs/download/koordinator); jangan menunggu assistant.

## 5c. Model auto-detect (/connect → /model)

- `/model` membaca katalog dari `opencode api GET /api/model` **dan** `opencode.json` provider/models.
- `refreshCatalog()` membandingkan mtime/size `opencode.json` + `auth.json`; kalau berubah (model/provider baru dari `/connect`), katalog langsung di-refresh walau TTL 60 detik belum habis.
- Model yang baru ada di config tetapi belum di API tetap muncul (context/tools dari config; unknown context tidak diblokir).
- Halaman `/model` reload otomatis tiap 15 detik; pilihan model baru langsung bisa disimpan dan dipakai orchestrator.
- Bukti uji: model dummy ditambahkan ke `opencode.json` → katalog 135→136 dan muncul di `/model/api/models`; setelah dihapus → 135.

## 6. Otonomi tool untuk agen (owner-granted)

Agen **boleh**:
- membuat skrip helper di `/tmp` atau `/var/mf-agents/tools/` (bukan di repo bounty),
- memasang tool lokal (npm/pip/apt) di `/tmp` atau `/var/mf-agents/tools/pack/`,
- mencari/mengunduh tool publik, docs, dan repo referensi untuk **dipelajari**,
- memakai `pack.mjs`, `size-rank.mjs`, `entry-eligibility.mjs`, `competitor-intel.mjs`,
- mengkloning entri publik ke direktori sementara untuk mempelajari teknik (bukan menyalin ke repo).

Agen **wajib**:
- verifikasi versi/license/output; catat tool yang dipakai,
- uji di salinan dulu; pertahankan entry terbaik,
- jaga determinisme, ukuran, dan aturan bounty.

Agen **dilarang**:
- menaruh `node_modules`/tool di repo bounty (kecuali aturan bounty mengizinkan),
- memakai network/model call **di dalam entry/sandbox**,
- menyalin kode pesaing ke repo, memalsukan transkrip, memakai secret,
- melewati gate, submit otomatis/cron, atau submit tanpa `submit.sh`.

## 7. Verifikasi arsitektur

```text
node /root/agent/audit.mjs      # invariant + pm2 + automation + pins + view alert
node /root/agent/test-infra.mjs # gate submit, duplicate tree, quota, overfit, status, audit
curl -s http://127.0.0.1:8791/api/view  # dashboard/API
```

Status terakhir yang diharapkan: `audit PASS`, `test PASS 24/24`, `/api/view` 200, error log view 0.