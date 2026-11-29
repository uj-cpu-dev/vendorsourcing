#!/usr/bin/env bash
# Disk alarm. A full DB volume during a crawl — which writes constantly — is
# the realistic way this setup loses data. Cron runs it every 10 minutes.
set -euo pipefail
THRESHOLD=80
for MOUNT in / /mnt/pgdata; do
  USED=$(df --output=pcent "$MOUNT" | tail -1 | tr -dc '0-9')
  if [ "$USED" -ge "$THRESHOLD" ]; then
    MSG="disk ${MOUNT} at ${USED}% on $(hostname)"
    logger -t vendorsourcing "$MSG"
    aws cloudwatch put-metric-data \
      --namespace VendorSourcing --metric-name DiskUsedPercent \
      --dimensions Mount="$MOUNT" --value "$USED" 2>/dev/null || true
    echo "$MSG" >&2
  fi
done
