#!/usr/bin/env node
// Blokir hardcode jawaban practice pada bounty final-set-different.
import fs from "node:fs";
import { finalSetDiffers } from "/var/mf-agents/tools/finaldiff.mjs";
const [repo, slug] = process.argv.slice(2);
if (!repo || !slug) process.exit(0);
if (!finalSetDiffers(slug)) process.exit(0);
const ENTRY = ["main.ts", "main.py", "solution.py", "index.js", "main.js", "main.cpp"];
const found = ENTRY.map(f => [`${repo}/${f}`, (() => { try { return fs.readFileSync(`${repo}/${f}`, "utf8"); } catch { return ""; } })()]).filter(([, t]) => t);
if (!found.length) process.exit(0);
const txt = found.map(([f, t]) => `\n// FILE ${f}\n${t}`).join("");
// Pola umum: tabel jawaban/cache practice yang diberi nama.
const named = /\b(CACHE|PRACTICE|ANSWERS|ANSWER_KEY|SOLUTIONS)\b\s*[:=]/i.test(txt);
// Pola deret move panjang (final set baru; hardcode practice pastilah gagal).
const seqs = (txt.match(/"([URFDLB][URFDLB'2 ]{15,})"/g) || []).length;
if (named || seqs >= 5) {
  console.error(`SUBMIT_BLOCKED_OVERFIT: ${seqs} deret practice / tabel cache terdeteksi (${found.map(([f]) => f.split("/").pop()).join(", ")}). Final set berbeda; hardcode practice gagal final. Buat solver umum.`);
  process.exit(1);
}
process.exit(0);
