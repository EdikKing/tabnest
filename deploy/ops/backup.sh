#!/bin/sh
set -eu
umask 077

root=/backups
stage=$(mktemp -d "$root/.pending.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM

pg_dump --format=custom --no-owner --no-privileges --file="$stage/tabnest.dump"
pg_restore --list "$stage/tabnest.dump" >/dev/null
(cd "$stage" && sha256sum tabnest.dump > SHA256SUMS)

stamp=$(date -u +%Y%m%dT%H%M%SZ)
destination="$root/tabnest-$stamp-${stage##*.}"
mv "$stage" "$destination"
printf '%s\n' "$destination"
