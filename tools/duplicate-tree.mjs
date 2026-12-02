#!/usr/bin/env node
// Block a resubmission whose files are byte-identical to our last entry (same git tree).
// The platform's duplicate_snapshot check only blocks OTHER accounts; this blocks our own
// duplicate work. Exit 0 = tree differs (ok), exit 1 = duplicate tree (block).
import { execFileSync } from "node:child_process";
const [repo, last] = process.argv.slice(2);
if (!repo || !last) { console.error("usage: duplicate-tree.mjs <repo> <last-commit>"); process.exit(2); }
const tree = (c) => {
  try { return execFileSync("git", ["-C", repo, "rev-parse", `${c}^{tree}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
};
const head = tree("HEAD");
const prev = tree(last);
if (!head || !prev) { console.log("TREE_UNKNOWN: cannot compare (commit not in repo) — allow"); process.exit(0); }
if (head === prev) {
  console.log(`DUPLICATE_TREE: HEAD tree ${head.slice(0, 12)} == last entry ${String(last).slice(0, 12)} tree. No file changed; resubmit is a duplicate.`);
  process.exit(1);
}
console.log(`TREE_DIFFERS: HEAD ${head.slice(0, 12)} vs last ${String(last).slice(0, 12)}`);