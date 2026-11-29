#!/usr/bin/env bash
# pre-push-check.sh — make sure nothing secret is about to go to GitHub.
#
#   ./infra/scripts/pre-push-check.sh
#
# Run before the first push. A repository is public or private today and
# the other thing tomorrow, and a password in the history stays there even
# after you delete the file — rewriting history is the only way out, and by
# then the credential has to be rotated anyway.
#
# Exits non-zero if anything looks wrong, so it can be used as a git hook:
#   ln -s ../../infra/scripts/pre-push-check.sh .git/hooks/pre-push

set -uo pipefail
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || { echo "not a git repo"; exit 1; }

bad=0
say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · secrets that must never be tracked"
for pat in '.env' '*.pem' '*.key' '*.p12'; do
  hits=$(git ls-files -- "$pat" 2>/dev/null)
  if [ -n "$hits" ]; then
    printf '  \033[31m•\033[0m TRACKED: %s\n' "$hits"
    bad=1
  else
    printf '  \033[32m✓\033[0m %s is not tracked\n' "$pat"
  fi
done

say "2 · is .env actually ignored?"
if git check-ignore -q .env 2>/dev/null; then
  echo "  ✓ .gitignore covers it"
else
  echo "  • .env is NOT ignored — add it to .gitignore before pushing"
  bad=1
fi

say "3 · anything large enough to be harvest output"
big=$(git ls-files -z | xargs -0 -I{} sh -c 'test -f "{}" && echo "$(wc -c <"{}") {}"' 2>/dev/null \
      | sort -rn | awk '$1 > 5000000' | head -5)
if [ -n "$big" ]; then
  echo "$big" | awk '{printf "  • %.1f MB  %s\n", $1/1048576, $2}'
  echo "    GitHub rejects files over 100MB and warns above 50MB."
  bad=1
else
  echo "  ✓ nothing over 5MB"
fi

say "4 · anything that looks like a credential in tracked files"
# Deliberately narrow. A broad scan on a real codebase is all false
# positives, and a check people ignore is worse than no check.
hits=$(git grep -nIE '(password|secret|api[_-]?key)\s*[:=]\s*["'"'"'][A-Za-z0-9/_+-]{16,}' \
        -- ':!*.md' ':!*test*' 2>/dev/null | head -10)
if [ -n "$hits" ]; then
  echo "$hits" | sed 's/^/  • /'
  bad=1
else
  echo "  ✓ nothing obvious"
fi

echo
if [ "$bad" = 0 ]; then
  printf '\033[32mSafe to push.\033[0m\n'
else
  printf '\033[31mFix the above before pushing.\033[0m\n'
  printf 'If a secret is already committed, rotate it — removing the file\n'
  printf 'does not remove it from the history.\n'
fi
exit "$bad"
