#!/bin/sh
set -eu
if [ "$#" -ne 2 ]; then
    printf '%s\n' 'usage: restore.sh tabnest-<backup-directory> <new-database>' >&2
    exit 2
fi
case "$1" in tabnest-*) ;; *) exit 2 ;; esac
case "$1" in *[!a-zA-Z0-9-]*) exit 2 ;; esac
case "$2" in ''|[!a-z]*|*[!a-z0-9_]*|postgres|template0|template1) exit 2 ;; esac
[ "${#2}" -le 63 ] || exit 2

backup="/backups/$1"
target=$2
(cd "$backup" && sha256sum -c SHA256SUMS)
pg_restore --list "$backup/tabnest.dump" >/dev/null

# createdb fails if the target exists, so the current database is never overwritten.
createdb "$target"
pg_restore --single-transaction --no-owner --no-privileges --dbname="$target" "$backup/tabnest.dump"
psql -X -v ON_ERROR_STOP=1 --dbname="$target" <<'SQL'
BEGIN;
ALTER TABLE sync_head ADD COLUMN IF NOT EXISTS generation uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE sync_head ADD COLUMN IF NOT EXISTS restored_at timestamptz;
UPDATE sync_head SET generation=gen_random_uuid(), restored_at=now();
TRUNCATE pairing_codes;
COMMIT;
SQL

# Keep later revocations when the source database is still available.
if revoked=$(psql -X -Atq -v ON_ERROR_STOP=1 --dbname="$PGDATABASE" -c 'SELECT id FROM devices WHERE revoked_at IS NOT NULL' 2>/dev/null); then
    for id in $revoked; do
        psql -X -q -v ON_ERROR_STOP=1 -v "device=$id" --dbname="$target" <<'SQL'
UPDATE devices SET revoked_at=coalesce(revoked_at,now()) WHERE id=:'device'::uuid;
SQL
    done
else
    printf '%s\n' 'Source database unavailable. Review device revocations before enabling remote access.' >&2
fi
psql -X -At -v ON_ERROR_STOP=1 --dbname="$target" -c 'SELECT library_id,seq,generation FROM sync_head'
printf 'Restored into %s. Set TABNEST_DATABASE to this database and recreate api and backup.\n' "$target"
