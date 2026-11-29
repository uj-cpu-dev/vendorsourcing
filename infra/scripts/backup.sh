#!/usr/bin/env bash
# =============================================================================
# Nightly pg_dump to S3.
#
# THIS is the real backup — not the EBS snapshot. A snapshot faithfully
# preserves a corrupted volume; a dump does not. Runs from cron at 03:15.
#
# The harvest is re-derivable, which is what makes self-hosting the database
# acceptable. But re-deriving costs real money and a night, so: back it up.
# =============================================================================
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a; . ./.env; set +a

: "${BACKUP_S3_BUCKET:?BACKUP_S3_BUCKET not set}"
STAMP=$(date -u +%Y-%m-%dT%H%M%SZ)
FILE="vendorsourcing-${STAMP}.dump"
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT

docker compose exec -T db pg_dump -U "$POSTGRES_USER" -d vendorsourcing \
  --format=custom --compress=9 > "$TMP/$FILE"

SIZE=$(stat -c%s "$TMP/$FILE")
if [ "$SIZE" -lt 100000 ]; then
  echo "FATAL: dump is only ${SIZE} bytes — refusing to upload" >&2
  exit 1
fi

aws s3 cp "$TMP/$FILE" "s3://${BACKUP_S3_BUCKET}/db/${FILE}" --only-show-errors
echo "$(date -uIs)  uploaded ${FILE} (${SIZE} bytes)"

# Keep 30 days. Set a bucket lifecycle rule too — belt and braces, and the
# lifecycle rule keeps working if this script ever stops running.
CUTOFF=$(date -u -d '30 days ago' +%Y-%m-%d)
aws s3 ls "s3://${BACKUP_S3_BUCKET}/db/" | while read -r d _ _ f; do
  [ "$d" \< "$CUTOFF" ] && aws s3 rm "s3://${BACKUP_S3_BUCKET}/db/${f}" --only-show-errors || true
done

# A backup you have never restored is a hypothesis. Day 10 proves this one.
