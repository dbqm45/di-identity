#!/bin/sh
# Daily backup of both databases on the host (the service's `identity` and Keycloak's `keycloak`), run from the
# directory with compose.yaml, e.g. from cron:
#   15 3 * * * cd /opt/di-identity && deploy/backup.sh >> backups/backup.log 2>&1
# Writes backups/<date>/<db>.dump (pg_dump custom format), keeps BACKUP_KEEP_DAYS (default 14) days and, with
# BACKUP_REMOTE set (an rsync target such as u123@u123.your-storagebox.de:di-identity), copies the folder off the
# machine. A dump holds Keycloak's client secrets and keys: the folder is 0700 and the remote must be private.
# Check a dump with deploy/restore-check.sh.
set -eu

dir="${BACKUP_DIR:-backups}"
keep="${BACKUP_KEEP_DAYS:-14}"
stamp="$(date -u +%Y-%m-%dT%H%MZ)"
out="$dir/$stamp"

umask 077
mkdir -p "$out"
for db in identity keycloak; do
  # The db service's superuser is `identity` (POSTGRES_USER), so it can read Keycloak's database too.
  docker compose exec -T db pg_dump --username identity --dbname "$db" --format custom > "$out/$db.dump"
  [ -s "$out/$db.dump" ] || { echo "backup: $db.dump is empty" >&2; exit 1; }
done
echo "backup: $out ($(du -sh "$out" | cut -f1))"

find "$dir" -mindepth 1 -maxdepth 1 -type d -mtime +"$keep" -exec rm -rf {} +

if [ -n "${BACKUP_REMOTE:-}" ]; then
  rsync -a --delete "$dir/" "$BACKUP_REMOTE/"
  echo "backup: copied to $BACKUP_REMOTE"
fi
