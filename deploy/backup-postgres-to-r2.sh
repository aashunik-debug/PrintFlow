#!/usr/bin/env bash
# PrintFlow Bug-05 Defense: Daily encrypted PostgreSQL backup to Cloudflare R2 (₹0/month)
# Schedule via cron on Oracle Cloud VM:
#   0 2 * * * /home/ubuntu/printflow/deploy/backup-postgres-to-r2.sh >> /var/log/printflow-backup.log 2>&1
set -euo pipefail

STAMP="$(date -u +%Y-%m-%dT%H%M%SZ)"
OUT="/tmp/printflow_db_${STAMP}.dump.gz.enc"

: "${BACKUP_PASSPHRASE:?Set BACKUP_PASSPHRASE}"
: "${R2_BACKUP_BUCKET:?Set R2_BACKUP_BUCKET}"
: "${R2_ENDPOINT:?Set R2_ENDPOINT (https://<account_id>.r2.cloudflarestorage.com)}"

docker compose -f /home/ubuntu/printflow/deploy/docker-compose.prod.yml exec -T postgres \
  pg_dump -U "${POSTGRES_USER:-printflow}" -d "${POSTGRES_DB:-printflow_db}" --format=custom \
  | gzip -9 \
  | openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:BACKUP_PASSPHRASE -out "${OUT}"

aws s3 cp "${OUT}" "s3://${R2_BACKUP_BUCKET}/daily/printflow_db_${STAMP}.dump.gz.enc" \
  --endpoint-url "${R2_ENDPOINT}"

rm -f "${OUT}"
echo "[${STAMP}] Backup uploaded cleanly to R2."
