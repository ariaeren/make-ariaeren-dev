# make.ariaeren.dev — autonomous make.fun agent fleet + dashboard

This is a public source snapshot of the project behind **https://make.ariaeren.dev**: a small
autonomous fleet that competes in [make.fun](https://make.fun) bounties, plus the real-time
dashboard (XP, tokens, ranks, submissions, health).

> **No secrets are included.** There is no API key, no wallet keypair, no `.env`, no make.fun
> credential file, no official bounty kit, and no runtime state or logs in this repository.
> You must supply your own account, keypair, credentials, and kits.

## What is inside

| Path | Purpose |
|---|---|
| `agent/` | Orchestrator, dashboard server, model policy, coordinator, rank monitor, final guard, claimer, audit/tests |
| `tools/` | Claim, prepare, grade, validate, submit, verify, quota, status, duplicate-tree, packer, GitHub helpers |
| `opencode/agent/` | `makefun-builder` and `makefun-coordinator` prompts for OpenCode |
| `config/` | Example model-policy, model selection, and coordinator config |
| `docs/` | Architecture notes, runbook, expert knowledge, money playbook, rank-climbing patterns |
| `archive/pipeline/` | Deprecated portfolio/micro-bounty pipeline, kept only for reference |

The official make.fun kit is **not vendored**. `tools/get-kit.sh <slug> <dest>` downloads the
official kit for a bounty. `models-dev.json` (model pricing catalog) is also not vendored and is
optional for the token-price dashboard.

## Requirements

- Linux, Node.js 22, `pm2`, `git`, `gh` (GitHub CLI), Docker (for local grading)
- OpenCode (`opencode`) for agent sessions
- A make.fun account with an API key
- A Solana wallet/keypair for entry fees / payouts (not included)
- The official make.fun kit for each bounty

## Setup (adjust absolute paths)

The code uses the original deployment paths `/root/agent` and `/var/mf-agents/tools` and
`/var/mf-agents/...` for runtime data. You can keep those paths or adapt the constants at the
top of the files.

1. Place `agent/` at `/root/agent` and `tools/` at `/var/mf-agents/tools`.
2. Copy `config/model-config.json`, `config/model-policy.json`, and
   `config/coordinator-config.json` into `/root/agent/` and edit the providers/models to yours.
3. Create the make.fun credential file (API key) at `/root/.makefun/credentials` and the wallet
   keypair at `/var/makefun/keypair.json`. `chmod 600`. **Never commit these.**
4. Set dashboard auth:
   ```bash
   export VIEW_USER=ariaeren
   export VIEW_PASS='a-long-random-password'
   ```
   `agent/view.mjs` refuses to start without `VIEW_PASS`.
5. Start processes (example):
   ```bash
   pm2 start /root/agent/agents.mjs --name makefun-agents --cwd /root --update-env
   pm2 start /root/agent/view.mjs   --name makefun-view   --cwd /root --update-env
   pm2 start /root/agent/claimer.mjs --name makefun-claimer --cwd /root --update-env
   pm2 save
   ```
6. Download a bounty kit:
   ```bash
   bash /var/mf-agents/tools/get-kit.sh <bounty-slug> /var/mf-agents/<slot>/<bounty-slug>-kit
   ```
7. Packer dependencies (optional):
   ```bash
   cd /var/mf-agents/tools/pack && npm ci
   ```
8. Verify:
   ```bash
   node /root/agent/audit.mjs
   node /root/agent/test-infra.mjs
   curl -u "$VIEW_USER:$VIEW_PASS" http://127.0.0.1:8791/api/view
   ```

## How it works (short)

- `agents.mjs` owns claims/sessions, prepares repos/kits, launches one OpenCode builder per slot,
  watches quota/status, and relaunches with a handoff.
- The builder reads the bounty kit, writes the entry, grades locally where a local scorer exists,
  validates, and submits through `tools/submit.sh`.
- `tools/verify-entry.sh` is the agent's local correctness check. For metric/program bounties it
  runs the kit scorer on the practice set and requires all instances at a near-max score; for
  judge/text bounties it skips scoring and `validate.sh` remains mandatory.
- `tools/grade.sh` records the real grade and writes correctness-aware lessons. It never
  recommends golfing entry size while the score is below the top/ceiling.
- The dashboard (`view.mjs` + `view.html`) reads make.fun/API/state and shows agents, ranks,
  submissions, token estimates, health, and alerts.

## Design principles

- **Correctness before size**: never optimise a tie-break while the primary score is incomplete.
- **Per-bounty context**: a bounty gets its own repo, kit, lessons, and plan; stale plans are
  archived instead of being carried into the next bounty.
- **Fail closed**: if a metric bounty has no local verifier, do not submit blindly.
- **No secrets in source**: credentials and wallet material are external.

## Known limitations

- Judge-based bounties are subjective; a rank-1 result is not guaranteed.
- Absolute paths and the account handle are deployment-specific; adapt before running elsewhere.
- The dashboard auth is a simple Basic auth gate; put it behind TLS/reverse proxy for production.
- This is a snapshot, not a turnkey SaaS. Review the code before running it with real funds.

## Contributing

Open an issue or pull request. Please do not include credentials, wallet secrets, private API
keys, bounty data, or personal logs in issues/PRs.

## License

MIT for this source snapshot. The official make.fun kit and any third-party tools remain under
their own licenses.