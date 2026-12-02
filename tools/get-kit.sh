#!/bin/bash
# Download the OFFICIAL kit from make.fun (never fabricate cli/kit.json/site.json yourself).
# usage: get-kit.sh <slug> <dest_dir>
set -uo pipefail
SLUG="${1:?slug}"; DEST="${2:?dest}"
mkdir -p "$DEST"
# Kit resmi hanya diunduh SEKALI. Improve rank = edit repo yang sudah ada, bukan ambil kit ulang.
# Kalau kit benar-benar rusak, repair manual dengan FORCE_KIT=1.
if [ -f "$DEST/kit.json" ] && [ -f "$DEST/cli/makefun.mjs" ] && [ "${FORCE_KIT:-0}" != "1" ]; then
  echo "KIT_EXISTS: $DEST sudah resmi dan lengkap — tidak diunduh ulang. Improve file repo yang ada (FORCE_KIT=1 hanya untuk repair)."
  exit 0
fi
TMP="$(mktemp -d)"
URL="https://make.fun/c/${SLUG}/kit"
echo "Downloading official kit: $URL"
curl -fsSL "$URL" -o "$TMP/kit.tar.gz" || { echo "KIT_FAIL: download gagal (slug salah / kit tidak tersedia)."; rm -rf "$TMP"; exit 1; }
tar xzf "$TMP/kit.tar.gz" -C "$DEST" --strip-components=1 2>/dev/null || tar xzf "$TMP/kit.tar.gz" -C "$DEST"
rm -rf "$TMP"
if [ -f "$DEST/kit.json" ] && [ -f "$DEST/cli/makefun.mjs" ]; then
  echo "KIT_OK: $DEST (kit.json + cli/makefun.mjs resmi)"
else
  echo "KIT_WARN: kit.json/cli tidak lengkap — periksa isi $DEST"; ls -la "$DEST" | head
fi
