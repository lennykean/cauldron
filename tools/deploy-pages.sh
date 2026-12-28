#!/bin/bash
# Install .github/workflows/pages.yml on the default branch of the destination
# repository. In Settings > Pages, select GitHub Actions. Use an existing release
# and a GitHub CLI login with permission to upload assets and run workflows.
#
# After CAULDRON_BRIDGE_INSTALLERS=DIR tools/build.sh, run: tools/deploy-pages.sh OWNER/REPOSITORY RELEASE_TAG
# To retry deployment without uploading again, run Publish Pages with the same tag.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# != 2 || ! $1 =~ ^[A-Za-z0-9-]+/[A-Za-z0-9_.-]+$ || ! $2 =~ ^[A-Za-z0-9][A-Za-z0-9._/-]*$ ]]; then
  echo "Usage: tools/deploy-pages.sh OWNER/REPOSITORY RELEASE_TAG" >&2
  exit 1
fi

# Only archive the packager's output. A previous preview may have extra files.
mkdir -p .work
temp=$(mktemp -d "$PWD/.work/deploy-pages.XXXXXXXX")
trap 'rm -rf "$temp"' EXIT
node tools/pages/package.mjs "$temp/site" --require-bridge --zip editor/dist/web/cauldron-extension.zip
archive="$temp/cauldron-pages.tar.gz"
python3 -I tools/pages/archive.py "$temp/site" "$archive"

# Keep the existing asset if this release was already uploaded.
gh release upload "$2" "$archive" --repo "$1"
gh workflow run pages.yml --repo "$1" -f "tag=$2"
