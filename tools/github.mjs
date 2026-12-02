#!/usr/bin/env node
// Ensure a bounty repo is a PUBLIC GitHub repo under the authenticated gh account,
// with the current commit pushed. No secrets are printed.
import fs from "node:fs";
import { execFileSync } from "node:child_process";
const [repo, slug] = process.argv.slice(2);
if (!repo || !slug) { console.error("usage: github.mjs <repo-dir> <slug>"); process.exit(1); }
if (!fs.existsSync(`${repo}/.git`)) { console.error("GITHUB_FAIL: bukan git repo"); process.exit(2); }
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...opts }).trim();
let commit = "";
try { commit = run("git", ["rev-parse", "HEAD"]); } catch { console.error("GITHUB_FAIL: repo belum punya commit/anchor"); process.exit(2); }
let owner = "";
try { owner = run("gh", ["api", "user", "--jq", ".login"]); } catch (e) { console.error("GITHUB_FAIL: gh belum login"); process.exit(3); }
const suffix = process.env.MF_REPO_SUFFIX || "";
const base = `makefun-${slug}${suffix}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 90);
const full = `${owner}/${base}`;
const branch = (() => { try { return run("git", ["symbolic-ref", "--short", "HEAD"]); } catch { return "master"; } })();
let url = "";
try {
  url = run("gh", ["repo", "view", full, "--json", "url", "--jq", ".url"]);
} catch {
  try {
    // Public repo required by make.fun for code/program entries.
    url = run("gh", ["repo", "create", full, "--public", "--source", ".", "--remote", "origin", "--push"]);
    const m = /https:\/\/github\.com\/[^\s]+/.exec(url); if (m) url = m[0].replace(/\.git$/, "");
  } catch (e) {
    console.error(`GITHUB_FAIL: create/push ${full} gagal: ${String(e.stderr || e.message || e).slice(0, 300)}`);
    process.exit(4);
  }
}
// repo_about check: a website on make.fun + topic makefun, set before submit.
try {
  run("gh", ["repo", "edit", full, "--homepage", `https://make.fun/bounty/${slug}`, "--add-topic", "makefun", "--description", `make.fun bounty entry: ${slug}`]);
} catch (e) {
  console.error(`GITHUB_WARN: repo About/topic belum bisa diset: ${String(e.stderr || e.message || e).slice(0, 160)}`);
}
try {
  let remote = "";
  try { remote = run("git", ["remote", "get-url", "origin"]); } catch {}
  if (!remote) run("git", ["remote", "add", "origin", `https://github.com/${full}.git`]);
  run("git", ["push", "origin", `HEAD:${branch}`]);
} catch (e) {
  console.error(`GITHUB_FAIL: push ${full} gagal: ${String(e.stderr || e.message || e).slice(0, 300)}`);
  process.exit(5);
}
console.log(JSON.stringify({ ok: true, repo: full, url: url || `https://github.com/${full}`, commit, branch }));
