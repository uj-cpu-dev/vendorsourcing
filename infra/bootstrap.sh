#!/usr/bin/env bash
# =============================================================================
# One-shot EC2 bootstrap. Ubuntu 24.04 on t4g.medium (arm64).
#
# Run as ubuntu, once, on a fresh instance.
#   sudo bash bootstrap.sh /dev/nvme1n1 app.example.com
#
# $1 = the EBS device for the database volume (lsblk to find it)
# $2 = the domain Caddy will get a certificate for
# =============================================================================
set -euo pipefail

DB_DEVICE="${1:?usage: bootstrap.sh <db-device> <domain>}"
APP_DOMAIN="${2:?usage: bootstrap.sh <db-device> <domain>}"
APP_USER=ubuntu
APP_DIR=/opt/vendorsourcing

echo "==> packages"
apt-get update -qq
# NOTE: no `awscli` here. Ubuntu 24.04 removed the AWS CLI v1 package from the
# archive; v2 ships only from AWS. Installed separately below.
apt-get install -y -qq ca-certificates curl gnupg unzip jq

echo "==> aws cli v2"
if ! command -v aws >/dev/null 2>&1; then
  # t4g is arm64 -> aarch64 build
  curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-aarch64.zip" -o /tmp/awscliv2.zip
  unzip -q -o /tmp/awscliv2.zip -d /tmp
  /tmp/aws/install --update
  rm -rf /tmp/awscliv2.zip /tmp/aws
fi
aws --version

echo "==> docker"
install -m 0755 -d /etc/apt/keyrings
# --batch --yes so a re-run overwrites the keyring instead of prompting, which
# would hang a non-interactive `sudo bash bootstrap.sh`.
curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  | gpg --batch --yes --dearmor -o /etc/apt/keyrings/docker.gpg
chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] \
https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" \
  > /etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin
usermod -aG docker "$APP_USER"

echo "==> node 22"
curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
apt-get install -y -qq nodejs

echo "==> caddy"
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
  | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
  > /etc/apt/sources.list.d/caddy-stable.list
apt-get update -qq
apt-get install -y -qq caddy

# ---------------------------------------------------------------------------
# Database volume. The DB must NOT live on the root volume — root is what gets
# replaced when the instance is rebuilt.
# ---------------------------------------------------------------------------
echo "==> database volume on ${DB_DEVICE}"
if ! blkid "$DB_DEVICE" >/dev/null 2>&1; then
  echo "    formatting (first run)"
  mkfs.ext4 -L pgdata "$DB_DEVICE"
else
  echo "    already formatted — leaving data intact"
fi
mkdir -p /mnt/pgdata
# by UUID, not device name: nvme device names are not stable across reboots
UUID=$(blkid -s UUID -o value "$DB_DEVICE")
grep -q "$UUID" /etc/fstab || echo "UUID=$UUID /mnt/pgdata ext4 defaults,nofail 0 2" >> /etc/fstab
mount -a

# Postgres must live in a SUBDIRECTORY of the mount point. ext4 always creates
# lost+found at the filesystem root, and initdb refuses to initialise into a
# directory that isn't empty.
mkdir -p /mnt/pgdata/data
chown 999:999 /mnt/pgdata/data   # postgres uid inside the container
chmod 700 /mnt/pgdata/data

echo "==> app dir"
mkdir -p "$APP_DIR" /srv/app /var/log/caddy
chown -R "$APP_USER:$APP_USER" "$APP_DIR" /srv/app

echo "==> caddy config"
install -m 0644 "$(dirname "$0")/Caddyfile" /etc/caddy/Caddyfile
mkdir -p /etc/systemd/system/caddy.service.d
cat > /etc/systemd/system/caddy.service.d/override.conf <<EOF
[Service]
Environment=APP_DOMAIN=${APP_DOMAIN}
EOF

echo "==> systemd units"
install -m 0644 "$(dirname "$0")/systemd/vendorsourcing-api.service"    /etc/systemd/system/
install -m 0644 "$(dirname "$0")/systemd/vendorsourcing-worker.service" /etc/systemd/system/
systemctl daemon-reload
systemctl enable docker caddy
systemctl start docker

# RESTART, not `enable --now`. The Ubuntu caddy package STARTS Caddy during
# apt-get install, using the stock /etc/caddy/Caddyfile that serves plain HTTP
# on :80. `--now` does nothing to an already-running unit, so our Caddyfile and
# APP_DOMAIN drop-in would never be read: Caddy sits on :80 for days, never
# requests a certificate, and 443 is simply closed. Cost us a whole session.
systemctl restart caddy
sleep 3
if ! ss -tln | grep -q ':443 '; then
  echo "  !! caddy is not listening on 443 — check: journalctl -u caddy -n 30"
  echo "     usually DNS for ${APP_DOMAIN} does not yet point at this instance"
fi

echo "==> disk alarm helper"
install -m 0755 "$(dirname "$0")/scripts/check-disk.sh" /usr/local/bin/check-disk.sh
cat > /etc/cron.d/vendorsourcing <<'EOF'
*/10 * * * * root /usr/local/bin/check-disk.sh
15 3 * * *   ubuntu /opt/vendorsourcing/infra/scripts/backup.sh >> /var/log/vs-backup.log 2>&1
EOF

cat <<EOF

  Bootstrap complete.

  Next:
    1. Put .env in ${APP_DIR}  (see .env.example)
    2. cd ${APP_DIR} && docker compose up -d
    3. ./infra/scripts/migrate.sh
    4. ./infra/scripts/load-zips.sh
    5. systemctl start vendorsourcing-api vendorsourcing-worker

  Reminder: turn on EC2 termination protection, and confirm the AWS account is
  on the PAID plan. On the Free plan the account is restricted when the \$200
  of credits run out, and that will happen mid-crawl.
EOF
