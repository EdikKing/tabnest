#!/bin/sh
set -eu
cd "$(dirname "$0")/../extension"
npm run typecheck
npm run build
version=$(node -p 'require("./package.json").version')
mkdir -p ../release
temp=$(mktemp -d)
trap 'rm -rf "$temp"' EXIT
archive="$temp/tabnest-$version-chrome.zip"
(cd dist && zip -q -r "$archive" .)
mv "$archive" ../release/
printf '../release/tabnest-%s-chrome.zip\n' "$version"
