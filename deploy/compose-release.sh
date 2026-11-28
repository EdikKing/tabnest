#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
project=${TABNEST_PROJECT:-tabnest}
env_file=${TABNEST_ENV_FILE:-"$root/.env"}
export TABNEST_CADDY_IMAGE=${TABNEST_CADDY_IMAGE:-caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0}

if [ "${1:-}" = "--https" ]; then
    shift
    set -- -f "$root/deploy/docker-compose.https.yml" "$@"
fi
if [ ! -r "$env_file" ]; then
    printf 'Missing environment file: %s\n' "$env_file" >&2
    exit 2
fi
exec docker compose --project-name "$project" --env-file "$env_file" \
    -f "$root/deploy/docker-compose.yml" -f "$root/deploy/docker-compose.release.yml" "$@"
