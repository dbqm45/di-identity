#!/bin/sh
# Restore test of a backup, read only for the running service: restores both dumps of a backup folder (default: the
# newest in backups/) into a throwaway Postgres container and checks that the suite realm and the service's tables
# are there. Run it after the first backup and then every quarter:
#   deploy/restore-check.sh [backups/<date>]
set -eu

dir="${1:-$(ls -d "${BACKUP_DIR:-backups}"/*/ 2>/dev/null | sort | tail -n 1)}"
dir="${dir%/}"
[ -n "$dir" ] && [ -s "$dir/identity.dump" ] && [ -s "$dir/keycloak.dump" ] || { echo "restore-check: no backup folder with both dumps" >&2; exit 1; }

name="di-identity-restore-check-$$"
image="${RESTORE_IMAGE:-postgres:16-alpine}"
trap 'docker rm -f "$name" > /dev/null 2>&1 || true' EXIT
docker run -d --name "$name" -e POSTGRES_PASSWORD=restore-check -e POSTGRES_USER=check "$image" > /dev/null
until docker exec "$name" pg_isready -U check > /dev/null 2>&1; do sleep 1; done
sleep 2 # the image restarts Postgres once after its first start

for db in identity keycloak; do
  docker exec "$name" createdb -U check "$db"
  docker exec -i "$name" pg_restore -U check --dbname "$db" --no-owner --no-privileges --exit-on-error < "$dir/$db.dump"
done

realm="$(docker exec "$name" psql -U check -d keycloak -tAc "select count(*) from realm where name = 'suite'")"
tables="$(docker exec "$name" psql -U check -d identity -tAc "select count(*) from information_schema.tables where table_schema = 'public'")"
[ "$realm" = 1 ] || { echo "restore-check: realm suite missing in $dir/keycloak.dump" >&2; exit 1; }
[ "$tables" -gt 0 ] || { echo "restore-check: no tables in $dir/identity.dump" >&2; exit 1; }
echo "restore-check: $dir ok (realm suite, $tables service tables)"
