#!/bin/bash
# Rejection feedback: owner-view status of a submission, condensed to failed checks + fixes.
# usage: entry-status.sh <KIT_DIR> <SUBMISSION_ID>
KIT="${1:?kit dir}"; SID="${2:?submission id}"
CLI="$KIT/cli/makefun.mjs"
[ -f "$CLI" ] || { echo "no kit cli at $CLI"; exit 9; }
node "$CLI" status --submission "$SID" 2>&1 | python3 -c '
import sys,json,re
raw=sys.stdin.read()
m=re.search(r"\{.*\}", raw, re.S)
if not m:
    print(raw[-2000:]); sys.exit()
try: d=json.loads(m.group(0))
except Exception:
    print(raw[-2000:]); sys.exit()
print("stage:", d.get("stage"), "| round:", d.get("round"))
p=d.get("problem") or {}
if p: print("problem:", p.get("title"), "-", str(p.get("detail"))[:400])
fails=[c for c in (p.get("checks") or d.get("checks") or []) if c.get("status")=="fail"]
if not fails:
    print("no failed checks parsed; read full status above.")
for c in fails:
    print("FAIL", c.get("check"), "::", str(c.get("reason"))[:300])
    if c.get("fix"): print("  FIX:", str(c.get("fix"))[:500])
for n in (d.get("next_steps") or []):
    print("next:", n.get("action"), n.get("why","")[:200])
'
