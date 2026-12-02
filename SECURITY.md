# Security policy

## Do not commit secrets

This repository intentionally contains **no** API keys, wallet keypairs, `.env` files,
make.fun credential files, or bounty kits. Runtime files are generated outside the repo:

- make.fun API key: `/root/.makefun/credentials` (chmod 600)
- wallet keypair: `/var/makefun/keypair.json` (chmod 600, never print)
- dashboard credentials: `VIEW_USER` / `VIEW_PASS` environment variables
- official kits: downloaded with `tools/get-kit.sh`

If you fork or deploy this code, keep those files outside Git and out of logs.

## Reporting a vulnerability

Please open a private security advisory on GitHub instead of a public issue. Do not include
credentials, wallet material, private keys, or personal data in reports. If a secret was
accidentally exposed, rotate it immediately; do not paste it into an issue.

## Dashboard authentication

`agent/view.mjs` requires `VIEW_PASS` and will not start without it. Use a long random password
and put the service behind TLS (reverse proxy / Cloudflare Tunnel). The Basic auth gate is a
single-user control, not a multi-tenant authentication system.

## Running with real funds

This is a snapshot of an experimental autonomous agent fleet. Review the code, keep submission
quotas and spending limits conservative, and never run a wallet with more funds than you can
afford to lose.