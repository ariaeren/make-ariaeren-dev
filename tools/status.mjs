#!/usr/bin/env node
// usage: node status.mjs [component...] [--json]
// components: website api mcp grading rewards judging. Default = api,grading.
import { readStatus } from "/var/mf-agents/tools/status-lib.mjs";
const args = process.argv.slice(2);
const json = args.includes("--json");
const need = args.filter(a => !a.startsWith("--"));
if (!need.length) need.push("api", "grading");
const s = await readStatus({ need, freshMs: 60_000, fixture: process.env.STATUS_FIXTURE || null });
if (json) console.log(JSON.stringify(s));
else console.log(`STATUS_${s.state.toUpperCase()} ${need.join(",")} — ${s.description}${s.stale ? " (stale cache)" : ""}${s.problems.length ? " · " + s.problems.map(p => `${p.id}:${p.status}`).join(", ") : ""}`);
process.exit(s.state === "hold" ? 2 : 0);
