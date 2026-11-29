#!/usr/bin/env bash
# =============================================================================
# Check that this working tree contains what the last handover shipped.
#
#   ./infra/scripts/verify-tree.sh
#
# Why this exists
# ---------------
# Changes arrive as a zip that gets extracted over the project. On 27 Aug a zip
# was extracted such that its `web/` files landed and its `db/` and `src/` files
# did not. Nothing complained. The frontend deployed against an API and a schema
# a version behind, and the first symptom was the word "NaN" on a card about
# money.
#
# Every step in that chain reported success. rsync said "sent 7849 bytes",
# deploy.sh said "Deployed", the migration runner said "schema up to date" — all
# true, and all describing a tree missing half a change.
#
# This is the missing assertion. db/MANIFEST holds a sha256 for every file the
# handover contained; this compares the tree against it and fails loudly on any
# file that is absent or has different content.
#
# Run it after extracting, BEFORE rsync. It is not a substitute for git; it is
# the smallest thing that catches the failure that actually happened.
#
# Regenerate after changing any listed file:
#   ./infra/scripts/verify-tree.sh --write
# =============================================================================
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1

MANIFEST=db/MANIFEST
FILES=db/MANIFEST.files

sha() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

if [ "${1:-}" = "--write" ]; then
  : > "$MANIFEST"
  while IFS= read -r p; do
    case "$p" in ''|\#*) continue ;; esac
    [ -f "$p" ] || { echo "cannot hash missing $p"; exit 1; }
    printf '%s  %s\n' "$(sha "$p")" "$p" >> "$MANIFEST"
  done < "$FILES"
  printf 'wrote %s (%s files)\n' "$MANIFEST" "$(wc -l < "$MANIFEST" | tr -d ' ')"
  exit 0
fi

[ -f "$MANIFEST" ] || { echo "no $MANIFEST — nothing to check against"; exit 0; }

printf '\n\033[1m==> checking the tree against %s\033[0m\n' "$MANIFEST"
fail=0
while read -r want path; do
  [ -n "${path:-}" ] || continue
  if [ ! -f "$path" ]; then
    printf '  \033[31mMISSING\033[0m  %s\n' "$path"; fail=1; continue
  fi
  got=$(sha "$path")
  if [ "$got" != "$want" ]; then
    printf '  \033[33mDIFFERS\033[0m  %s\n' "$path"; fail=1; continue
  fi
  printf '  \033[32mOK\033[0m       %s\n' "$path"
done < "$MANIFEST"

echo
if [ "$fail" -ne 0 ]; then
  printf '\033[31mThe tree does not match the manifest. Do NOT deploy.\033[0m\n\n'
  printf 'MISSING means the zip was extracted somewhere other than this\n'
  printf 'directory. Re-extract from the project root and run this again.\n\n'
  printf 'DIFFERS is expected if you edited the file on purpose. If you did\n'
  printf 'not, you have two versions of the project on disk.\n\n'
  exit 1
fi
printf '\033[32mTree matches the manifest.\033[0m Safe to rsync.\n\n'
