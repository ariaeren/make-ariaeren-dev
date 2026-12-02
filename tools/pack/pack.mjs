#!/usr/bin/env node
// Pack a correct spreadsheet evaluator into a tiny main.ts.
//
// Pipeline: esbuild (bundle + minify TS/JS) -> terser (compress + mangle) ->
// brotli -q 11 -> base64 -> a ~200-byte unpacker in main.ts.
//
// The bounty counts every byte of the repository; the packed main.ts is what competes on
// the size tie-break. The payload stays in main.ts (no extra file), is decompressed with
// Node's built-in zlib, and the unpacked program is executed with the CommonJS require
// shim. No network, no external file read, no wall clock.
//
// usage: node /var/mf-agents/tools/pack/pack.mjs <input.ts> <out-main.ts> [--no-terser]
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync } from "node:child_process";

const [input, out, ...flags] = process.argv.slice(2);
if (!input || !out) { console.error("usage: pack.mjs <input.ts> <out-main.ts> [--no-terser]"); process.exit(2); }
const HERE = path.dirname(new URL(import.meta.url).pathname);
const ESBUILD = path.join(HERE, "node_modules/.bin/esbuild");
const TERSER = path.join(HERE, "node_modules/.bin/terser");
const tmp = `${out}.tmp.${process.pid}`;
const min = `${tmp}.min.js`;
const ter = `${tmp}.ter.js`;

try {
  execFileSync(ESBUILD, [input, "--bundle", "--minify", "--platform=node", "--format=cjs",
    "--target=node22", "--legal-comments=none", `--outfile=${min}`], { stdio: ["ignore", "ignore", "inherit"] });
  let codeFile = min;
  if (!flags.includes("--no-terser")) {
    try {
      execFileSync(TERSER, [min, "-c", "passes=3", "-m", "toplevel", "--format", "comments=false", "-o", ter],
        { stdio: ["ignore", "ignore", "inherit"] });
      if (fs.existsSync(ter) && fs.statSync(ter).size > 0) codeFile = ter;
    } catch { /* keep the esbuild minified output */ }
  }
  const code = fs.readFileSync(codeFile);
  const br = zlib.brotliCompressSync(code, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } });
  const b64 = br.toString("base64");
  // CommonJS shim: the bundle may use require/module/exports/__dirname/__filename.
  // Minimal deterministic unpacker: direct eval keeps `require` in scope for the CJS bundle.
  // ~120 B smaller than the full Function shim and byte-identical on the practice set.
  const wrapper =
`import z from'node:zlib';import{createRequire as c}from'node:module';const require=c(import.meta.url);` +
`eval(z.brotliDecompressSync(Buffer.from('${b64}','base64'))+'')`;
  fs.writeFileSync(out, wrapper);
  const size = fs.statSync(out).size;
  console.log(`PACK input=${fs.statSync(input).size}B min=${code.length}B brotli=${br.length}B b64=${b64.length}B main.ts=${size}B`);
  console.log(`PACK out=${out}`);
  if (size > 4096) console.log(`PACK WARN: ${size}B > 4 KB; code-golf the evaluator or improve packing (see RULES size cap 8,192B).`);
} finally {
  for (const f of [min, ter, tmp]) { try { fs.unlinkSync(f); } catch {} }
}