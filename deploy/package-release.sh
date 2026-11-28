#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$root"
version=$(node -p 'require("./extension/package.json").version')
name="tabnest-$version"
docs="docs/release/$version"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

mkdir -p release

webstore() {
    npm --prefix extension run typecheck
    npm --prefix extension run build:webstore
    (cd extension/dist-webstore && zip -q -X -r "$stage/$name-webstore.zip" .)
    unzip -tq "$stage/$name-webstore.zip"
    mv "$stage/$name-webstore.zip" release/
}

compose() {
    bundle="$stage/$name"
    mkdir -p "$bundle/deploy" "$bundle/server"
    cp deploy/compose-release.sh "$bundle/compose.sh"
    cp deploy/release.env.example "$bundle/.env.example"
    cp .dockerignore "$bundle/"
    cp -R deploy/Dockerfile deploy/Caddyfile deploy/docker-compose*.yml deploy/ops "$bundle/deploy/"
    cp -R server/go.mod server/go.sum server/cmd server/internal "$bundle/server/"
    cp "$docs/部署.md" "$bundle/README.md"
    cp "$docs/升级与回滚.md" "$docs/发布说明.md" "$bundle/"
    COPYFILE_DISABLE=1 tar -C "$stage" -czf "$stage/$name-compose.tar.gz" "$name"
    mv "$stage/$name-compose.tar.gz" release/
}

materials() {
    mkdir -p "$stage/materials"
    cp "$docs/上架材料.md" "$docs/隐私政策.md" "$docs/发布说明.md" \
        "$docs/升级与回滚.md" "$docs/验证记录.md" "$docs/验证事件.jsonl" "$stage/materials/"
    cp -R "$docs/media" "$stage/materials/"
    python3 - "$stage/materials" "$stage/$name-release-materials.zip" <<'PY'
from pathlib import Path
from sys import argv
from zipfile import ZIP_DEFLATED, ZipFile

root = Path(argv[1])
with ZipFile(argv[2], 'w', ZIP_DEFLATED) as archive:
    for path in sorted(root.rglob('*')):
        if path.is_file():
            archive.write(path, path.relative_to(root))
PY
    mv "$stage/$name-release-materials.zip" release/
}

checksums() {
    (
        cd release
        set -- "$name-webstore.zip" "$name-compose.tar.gz" "$name-release-materials.zip"
        if [ -f "$name-chrome.zip" ]; then
            set -- "$@" "$name-chrome.zip"
        fi
        shasum -a 256 "$@" > "$stage/SHA256SUMS-$version.txt"
    )
    mv "$stage/SHA256SUMS-$version.txt" release/
}

case "${1:-all}" in
    webstore) webstore ;;
    compose) compose ;;
    materials) materials ;;
    checksums) checksums ;;
    all) webstore; compose; materials; checksums ;;
    *) printf 'usage: %s [webstore|compose|materials|checksums|all]\n' "$0" >&2; exit 2 ;;
esac
