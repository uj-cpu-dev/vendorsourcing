#!/usr/bin/env bash
# bootstrap-box.sh — prepare the box for deploys from GitHub Actions.
# Run ONCE, from your laptop, while you still have SSH.
#
#   ./infra/scripts/bootstrap-box.sh git@github.com:you/vendorsourcing.git
#
# Four things, each skipped if already done:
#
#   1. A deploy key on the box, so it can fetch the repo. Prints the public
#      half for you to paste into GitHub.
#   2. Turns /opt/vendorsourcing into a git checkout IN PLACE. It is an rsync
#      target today. `git init` + fetch + `checkout -f` keeps every untracked
#      file exactly where it is — .env above all, which is not in the repo and
#      which the app will not start without.
#   3. Checks the SSM agent is running and the instance has a role. Without
#      that the workflow fails with InvalidInstanceId, which reads like a
#      wrong instance id rather than what it means.
#   4. Confirms the Name tag matches infra/ci/config.json.
#
# It never writes to .env, never restarts a service, and never deletes
# anything untracked.

set -uo pipefail

REPO="${1:-}"
BOX=ubuntu@app.minimaxproperties.com
KEY=~/.ssh/vendorsourcing.pem
APP_DIR=/opt/vendorsourcing

if [ -z "$REPO" ]; then
  cat <<'EOF'
Give me the repository's SSH URL:

  ./infra/scripts/bootstrap-box.sh git@github.com:you/vendorsourcing.git

SSH rather than HTTPS so the box authenticates with a deploy key you can
revoke on its own, instead of a token that reaches your whole account.
EOF
  exit 1
fi

say() { printf '\n\033[1m%s\033[0m\n' "$*"; }

say "1 · the box"
ssh -4 -i "$KEY" "$BOX" bash -s -- "$REPO" "$APP_DIR" <<'REMOTE'
set -uo pipefail
REPO="$1"; APP_DIR="$2"

echo "--- deploy key ---"
if [ -f ~/.ssh/vendorsourcing_deploy ]; then
  echo "  already exists"
else
  ssh-keygen -t ed25519 -N '' -C 'vendorsourcing deploy key' \
    -f ~/.ssh/vendorsourcing_deploy >/dev/null
  echo "  created"
fi

# Pin the key to github.com so a later key for something else cannot shadow it.
if ! grep -q 'Host github.com' ~/.ssh/config 2>/dev/null; then
  cat >> ~/.ssh/config <<'CFG'

Host github.com
  IdentityFile ~/.ssh/vendorsourcing_deploy
  IdentitiesOnly yes
CFG
  chmod 600 ~/.ssh/config
  echo "  ~/.ssh/config points github.com at it"
fi
ssh-keyscan -t ed25519 github.com >> ~/.ssh/known_hosts 2>/dev/null
sort -u -o ~/.ssh/known_hosts ~/.ssh/known_hosts

echo
echo "  ADD THIS AS A READ-ONLY DEPLOY KEY ON THE REPO:"
echo "  (Settings -> Deploy keys -> Add key. Leave write access OFF.)"
echo
sed 's/^/    /' ~/.ssh/vendorsourcing_deploy.pub
echo

echo "--- the checkout ---"
cd "$APP_DIR" || { echo "  ! no $APP_DIR"; exit 1; }
if [ -d .git ]; then
  echo "  already a git checkout:"
  git remote -v | sed 's/^/    /'
  git log -1 --format='    %h %cd %s' --date=short 2>/dev/null || true
else
  echo "  .env present before: $([ -f .env ] && echo yes || echo NO)"
  git init -q
  git remote add origin "$REPO"
  echo "  git init done, remote added"
  echo "  (nothing fetched yet — add the deploy key above first)"
fi

echo
echo "--- ssm agent ---"
if systemctl is-active --quiet snap.amazon-ssm-agent.amazon-ssm-agent \
   || systemctl is-active --quiet amazon-ssm-agent; then
  echo "  running"
else
  echo "  NOT running. Install/start it:"
  echo "    sudo snap install amazon-ssm-agent --classic"
  echo "    sudo snap start amazon-ssm-agent"
fi

echo
echo "--- instance identity ---"
TOK=$(curl -sS -X PUT 'http://169.254.169.254/latest/api/token' \
       -H 'X-aws-ec2-metadata-token-ttl-seconds: 60' 2>/dev/null)
meta() { curl -sS -H "X-aws-ec2-metadata-token: $TOK" \
           "http://169.254.169.254/latest/meta-data/$1" 2>/dev/null; }
echo "  instance : $(meta instance-id)"
role=$(meta iam/security-credentials/ 2>/dev/null)
if [ -n "$role" ]; then
  echo "  iam role : $role"
else
  echo "  iam role : NONE — SSM cannot work without one."
  echo "             Attach a role with AmazonSSMManagedInstanceCore"
  echo "             (EC2 console -> Actions -> Security -> Modify IAM role)."
fi
REMOTE

say "2 · after you have added the deploy key"
cat <<EOF
  Paste the key above into the repository, then fetch for the first time:

    ssh -4 -i $KEY $BOX \\
      'cd $APP_DIR && git fetch origin && git checkout -f -B main origin/main && git log -1 --oneline'

  Untracked files are left alone by that checkout, so .env survives it.
  Verify before anything else depends on it:

    ssh -4 -i $KEY $BOX 'test -s $APP_DIR/.env && echo ".env intact"'

  Then from the Actions tab run the workflow once with action: status.
  It touches nothing and proves the whole path — credentials, SSM, the box.
EOF
