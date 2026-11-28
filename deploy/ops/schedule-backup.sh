#!/bin/sh
set -eu
interval=${TABNEST_BACKUP_INTERVAL_SECONDS:-86400}
case "$interval" in ''|*[!0-9]*) exit 2 ;; esac
[ "$interval" -ge 60 ] || exit 2
sleeper=
trap '[ -z "$sleeper" ] || kill "$sleeper" 2>/dev/null || true; exit 0' INT TERM

while :; do
    if /ops/backup.sh; then
        find /backups -mindepth 1 -maxdepth 1 -type d -name 'tabnest-*' -mtime +29 -exec rm -rf {} \;
        sleep "$interval" &
    else
        printf '%s\n' 'TabNest backup failed. Retrying in 60 seconds.' >&2
        sleep 60 &
    fi
    sleeper=$!
    wait "$sleeper"
    sleeper=
done
