# Make.fun Agent Infrastructure — Runbook

## Processes
- `makefun-agents` — orchestrator: claims, sessions, watchdogs, model fallback.
- `makefun-view` — public dashboard + `/model` (Basic auth).
- `makefun-claimer` — participation claim only.
- OpenCode automations: `rank-monitor-top10` (15m), `final-guard-finished` (30m),
  `makefun-coordinator-glm` (5m). Current coordinator model: `freemodel/claude-haiku-5.5`
  (free Claude 5.5). Opus 5.5 is paid (403 upgrade_required); switch with `COORDINATOR_MODEL`.
- Coordinator: `/root/agent/coordinator.mjs` (blackboard + directives) and
  `/root/agent/coordinator-run.sh` (GLM-5.3; NVIDIA endpoint fallback to Alibaba GLM).
  It writes per-slot `work/improve/submit/wait/block` directives; orchestrator obeys them.
  Watchdogs defer to active directives and remain safety nets for quota/status/pin/ended.
  A coordinator `wait` (quota/opening) suppresses claim-turn blocking; a work/improve
  directive shortens the relaunch pause to 2 minutes;
  a hard stall (15 turns / 90 minutes without progress) still blocks, so directives cannot loop forever.
  `make.ariaeren.dev` exposes `coordinator.directives`, model, last tick, per-slot directive,
  live console (recent tool commands/short text per slot, sanitized), log age and next wake.
  The dashboard is the public control room; no PID/session/credential is exposed. Only 3 automations are allowed: rank-monitor,
  final-guard, coordinator. One live session per slot; archived sessions are history only.

## Hard invariants
1. One claim per slot; one session per bounty; no duplicate slug/session.
2. Claim/files are never released on stall. Stall => `blocked` (work preserved).
3. `blocked` is only woken by explicit `WAKE`/`STRATEGI BARU`/`RONDE` nudge or `reviewAt`.
4. Claims run only after `opensAt`; pre-open sessions are invalid.
5. Paid-fee and human-required bounties are hard-rejected.
6. Every program/agent bounty needs a REAL grade before submit.
7. Scoregap is written only by `grade.sh` (`source=grade-local`, commit, size, best_size).
8. Practice-vs-final-different bounties use GENERALIZATION mode, not dev-cache bands.
9. Overfit/hardcode practice is blocked (single source: `overfit-gate.mjs`).
10. Every successful `submit.sh` auto-pins the exact graded commit; `final-guard` is the backstop.
11. Ended bounties auto-release; only then sessions/files may be purged.
12. Orchestrator (never the agent) releases a claim: ended, ghost, TOTAL/hard quota exhausted, or banned.
    Daily quota exhausted pauses instead (claim/session/files preserved).

## State machine
`WAITING_OPEN -> BUILDING -> GRADING -> SUBMITTING -> WAITING_ROUND/ENDED`
`any active -> BLOCKED` on HOPELESS / 5 turns no progress (8 turns for final-set-different,
where progress = new graded score/commit, not file mtime) / stall.
`BLOCKED -> BUILDING` only by explicit WAKE/STRATEGI/RONDE.

## Gates
- Status make.fun (`status.make.fun/api/v2/summary.json`, cached 60s): `hold`/unknown blocks
  claim, grade, submit, and new agent sessions; `slow` allows with warning. Status page stale/
  unreachable = fail closed (hold).
- Claim: API verified, no ghost, no recording/X/site/human, fee=0, quota>0 (or blind slot),
  field<1000 + paid>=10 unless priority-slugs.
- Grade: repo clean commit, official `grade-local`, real scoregap with provenance.
- Submit:
  - same-set: rank band (100→50→20→5→1) + size tie-break.
  - quota (ALL claims, not only priority): daily cap exhausted => claim/session/file
    PRESERVED, pause until reset; only total/hard exhaustion releases the claim and clears priority.
  - judge-only (`Judge win rate`, Growth/Writing): score gate skipped (no deterministic grade);
    validate + overfit + anti-spin still mandatory.
  - final-set-different (`finaldiff.mjs`): dev band ignored; score must beat measured house baseline;
    submitted size must equal graded size and be <= `best_size` (tie-break).
  - overfit: hardcoded practice blocked.
  - anti-spin: identical commit blocked; no `--competition`/`--commit` = hard fail (no gate bypass).

## External skills (skills.sh)
- Installed globally for OpenCode: `diagnosing-bugs`, `code-review` only.
  They are available to all agents/bounties but are NOT auto-loaded; use only when the task
  matches (bug/perf diagnosis, review). `code-review` can spawn subagents, so it costs tokens;
  do not use it every iteration.
- Removed: `makefun-pollinations` and Claude-only `git-guardrails-claude-code`; Pollinations
  provider policy entries cleaned. No agent/bounty depends on them.

## Skill playbooks
- `/var/mf-agents/skills/*.md` are category playbooks (rubiks, checkers, trading, spreadsheet,
  games, image, desk, growth, code) with best-known algorithms and GitHub references.
- `skill-context.mjs` copies the right one to `<slug>-skills.md`; it is injected with
  criteria/map/lessons/intel and refreshed for every active claim.

## Deterministic strategy engine
- `strategy.mjs` converts the blackboard into safe per-slot actions each tick: target from rank
  ladder + paid-tier intel, quota/opening handling, no-submit-below-target, no-regression.
- The LLM coordinator is only called for ambiguous/blocked strategy review (at most every 30m);
  otherwise `strategy-only` writes directives. This is the main token saving and removes
  coordinator/model dependency for routine decisions.
- `/model` still controls the coordinator model for those review ticks.

## Agent context layer (token efficiency)
- `agent-context.mjs` builds `<slug>-map.md` (compact repo symbols/paths) and
  `<slug>-lessons.md` (best grade history) before a worker starts. The worker reads
  criteria + map + lessons once instead of ls/find/read whole repos.
- `grade.sh` has a grade cache: same clean commit already graded => `GRADE_CACHED`
  (no second grade-local) unless `FORCE_GRADE=1`. This is the main token/time saver.
- Lessons are appended only on a new best grade; retrieval is top-K by slug/score.
- `/model` also controls the coordinator model (`coordinator-config.json`), not only slots 1-4.
- Submission is quota-disciplined: regression (current commit score < best) is blocked; same-set below the next paid tier, and final-set bounties
  with a top-N practice qualification, are blocked by `submit-gate` until the target is met.
- `competitor-intel.mjs` fetches the live top 10/bands/sizes/titles, computes gap, writes
  `<slug>-intel.md`; the worker must identify one decisive lever and attack it.
- Intel also computes `Overtake 100 ranks`: our rank/score, score at rank-100, and the delta.
  The coordinator directive targets that rank-100 score (not cache top); if beaten, demand one
  measured leap, never a repeat/surrender.
- `refreshAgentContext` regenerates map/lessons/intel for EVERY active claim/bounty when its
  repo HEAD changes (not just the first prepare): all slots get the same intelligence layer.
- Inspired by codegraph/Graft (navigation), claude-mem/agentmemory (top-K memory),
  TokenEconomizer (loop/budget), SoL-Pi/Headroom (compact observations), Reflexion (lessons).

## Model-agnostic intelligence
- No model swap is used as a fix. Intelligence lives in files: skills, map, lessons, opponent
  intel, handoff, deterministic strategy, target ladder and gates. Changing the model keeps
  the same claim, repo, best score, target and directive.
- Automatic fallback is only for provider outage/quota, never for performance.

## Interruption recovery
- `handoff.mjs` marks `INTERRUPTED DIRTY` when the worktree has uncommitted work, and prints the
  last accepted submission checkpoint written by `submit.sh`. Never reset/checkout; inspect,
  commit the real WIP, then use grade-cache or re-grade, and recover pin.
- Claims/repos/sessions are never released because a process was killed; watchdog relaunches
  the same session after the pause; provider/status/quota interruptions pause with backoff.
- Coordinator interruption: deterministic `strategy.mjs` directives remain authoritative;
  LLM session rotates on quota/context error; no duplicate decisions.

## Targets: paid places vs practice cut
- The target floor comes from the competition API `paidPlaces`, not a hardcoded 50.
  A 10-place bounty (e.g. the 4KB checkers run) pays top 10 only; top 50 is just the
  46-entrant practice qualification line.
- `competitor-intel.mjs` now writes `paid_places`, `paid_tier_rank/score` (money) and
  `cut_tier_rank/score` (qualification). `strategy.mjs` keeps improving to the paid
  tier; `submit-gate.mjs` lets a submit clear the cut but still warns that money is higher.
- Never stop when the cut is cleared: a cut rank pays nothing.

## Operational noise (grades/tools)
- One grade-local at a time: `grade.sh` takes `/var/mf-agents/.grade.lock` (flock, 30 min
  wait) and runs the CLI with `nice -n -10`. Concurrent grades used to fight the same cores
  and a 60 s bot wall budget (timeouts).
- Practice nondeterminism: a practice instance's house seed is random, so the replay always
  mismatches. `grade.sh` now records the real live-pass score with a `live-only` note instead
  of failing; the deterministic harness (`futility=null`) remains the A/B tool.
- `scoregap.mjs` stores `best_commit` (the commit that owns `best_size`); `submit-gate` accepts
  that commit and uses `best_size`; `test-infra` validates the best entry, not a later
  docs-only/larger grade. A missing size is read from the committed tree, not by re-grading.
- Prune stale `session-bounties.json` entries when a session is gone from `session_v2`
  (audit invariant). Kill debug/headless browsers after screenshots; one stray Chrome cost
  ~1 core and caused a grade timeout.

## Dashboard (view.html + view.mjs)
- Windows XP (Luna) chrome: title bar, toolbar, tab strip, status bar, taskbar; the
  toolbar+tabs are sticky, the taskbar is hidden on phones. Theme toggle = XP day/night.
- Mobile-first tabs: Agen / Bounty / Token / Koordinasi / Lainnya. Deep links: `#agents`,
  `#bounties`, `#tokens`, `#coord`, `#more`, `#session=<slot>`.
- **Terminal** tab: Linux-style prompt for the selected agent's real session —
  `$ command` lines (shell/read/write/edit), outputs, `[think]`/`[agent]` lines,
  Live/Pause, "Muat semua", "Bersihkan". The Agen tab's Live console is a mini
  terminal tail across all slots. Scroll is preserved unless you are at the bottom.
- "Lihat sesi penuh" opens the complete, secret-redacted transcript from the opencode DB
  (`session_message` + `session_part`). Default is the last 250 messages; "Muat semua"
  loads the entire session. The session picker also lists archived sessions.
- `GET /api/view` carries `tokens` from `session_v2`: total/per-slot/per-session,
  `wasted` (archived sessions), `cache_read`, `cost`, `today`, `churn` (<2 min sessions).
- `GET /api/agent/<slot>/session?limit=250|0&session=<id>&maxChars=20000` returns the
  transcript; secrets/paths are scrubbed server-side.

## Session/model independence
- Every launch injects `handoff.mjs`: claim, repo/kit, criteria/map/lessons/intel paths,
  best real grade, quota/submit hold, coordinator directive. A new session or a changed
  model inherits the same bounty brain from files — no re-exploration and no lost context.
- Model changes preserve repo/claim/scoregap/lessons; only the runtime model changes.
  Capability still depends on the chosen model; use the strong model for hard bounties.

## Round / cutoff bounties
- `roundWatchdog` nudges 90 minutes before each blind cutoff; only entries received before
  cutoff are judged in that round. Submit only a new best/qualified entry, then pin.
- Do not spend quota on duplicate/weak entries; keep improving for the next round. The only
  exception is the final cutoff with no entry at all: submit the best available once so the
  round is not zero, then pin.
- Target ladder applies per round/phase; final set/qualification still gates submission.

## Reward floor
- `/var/mf-agents/policy.json` sets `min_reward_usd: 100`.
- Claim/auto-assign/opportunities reject bounties below the floor; active claims below it are
  released by `rewardFloorWatchdog` (files kept until ENDED). This keeps low-value $2 bounties
  from consuming slots/tokens.

## Desk/v1
- Harness `desk/v1` is a different flow: `prepare-bounty.sh` calls `desk-prepare.mjs`,
  which joins the round, clones the campaign repo at the current head, and writes
  `<slug>-desk.json` (campaign/open_unit/head/allowed_paths). The worker builds ONE
  finding and submits with `desk-submit.sh`; `grade.sh`/`submit.sh` are blocked for desk.
- If all findings are already credited, the worker writes `HOPELESS.md`; the orchestrator
  releases the claim so the slot moves on (files kept until ENDED).
- Desk eligibility uses `effective_field` = valid ranked entries, not submission count
  (e.g. 5,800 submissions but 39 ranked and 50 paid places).

## GitHub
- Account: `ariaeren` via `gh` (repo scope, credential helper store).
- `prepare-bounty.sh` creates a PUBLIC repo `ariaeren/makefun-<slug>` after opening
  (make.fun rejects `init`/repo before opening) and pushes the anchor commit.
- `submit.sh` pushes HEAD before submit and uses `--repo-url` when the repo is public;
  falls back to `--source` bundle only if GitHub/push is unavailable.
- Never publish secrets: only tracked files are pushed (`.makefun/system-prompt.md` is the
  kit prompt, `.makefun/freshness.json` is the anchor; no wallet keys/API keys).

## Tools
- `/var/mf-agents/tools/claim.mjs` — atomic claims/release, quota/fee/human gates.
- `/var/mf-agents/tools/opportunities.mjs` — real feed, fee/quota enrichment.
- `/var/mf-agents/tools/grade.sh` — official grade + real scoregap + baseline measurement
  (timeout `GRADE_TIMEOUT`, default 1200s; size line required).
- `/var/mf-agents/tools/github.mjs` — ensure public repo + push (idempotent, no secrets).
- `/var/mf-agents/tools/prepare-bounty.sh` — repo/kit + anchor + GitHub BEFORE session; fails closed
  if kit/anchor unavailable (make.fun rejects init before opening).
- `/var/mf-agents/tools/submit.sh` — gates BEFORE validation, then submit.
- `/var/mf-agents/tools/submit-gate.mjs` — band/generalization/baseline/commit/size.
- `/var/mf-agents/tools/quota-policy.mjs` — single source quota policy (ok/daily/total/unknown)
  used by claim.mjs and the all-claim quota watchdog.
- `/var/mf-agents/tools/finaldiff.mjs` — single source practice-vs-final detection
  (practice + final draws/new set/after deadline; used by agents, rank-monitor, gates).
- `/var/mf-agents/tools/criteria.mjs` — criteria generator; description is NOT truncated
  (the final-draw sentence must survive or a final-set bounty is misread as same-set).
- `/var/mf-agents/tools/opportunities.mjs` — filters human lanes (X-post, recording,
  Minecraft/GTA6) at the source, so feeds/UI never suggest them.
- `/var/mf-agents/tools/overfit-gate.mjs` — hardcode practice block.
- `/root/agent/audit.mjs` — invariant audit; must print PASS.

## Maintenance checks
```
node /root/agent/audit.mjs
node /root/agent/test-infra.mjs
bash -n /var/mf-agents/tools/{claim,grade,submit,prepare-bounty,get-kit,baseline}.sh
node --check /root/agent/{agents,view,rank-monitor,final-guard,model-policy}.mjs
node --check /var/mf-agents/tools/{claim,opportunities,scoregap,submit-gate,overfit-gate,finaldiff}.mjs
curl -s https://make.ariaeren.dev/api/view | jq '.alerts'
```

## Unblock
Write a nudge with an explicit prefix and a concrete strategy:
`{"slot":1,"text":"WAKE: ...","at":<ms>}` to `/root/agent/.nudge-queue.jsonl`.
Automatic rank/improve nudges are ignored while blocked.

## Files
- state: `/root/agent/agents-state.json`
- claims: `/var/mf-agents/claims.json`
- session map: `/root/agent/session-bounties.json`
- scoregap: `/var/mf-agents/scoregap.json`
- baselines: `/var/mf-agents/baselines.json`
- priority: `/var/mf-agents/priority-slugs.json`
- criteria: `/var/mf-agents/criteria/<slug>.{md,json}`
- model config: `/root/agent/model-config.json` (written only by `/model`).
