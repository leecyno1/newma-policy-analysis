#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

if [[ $# -ne 1 || "$1" != /* || "$1" == "$root" || "$1" == "$root/"* ]]; then
  echo "Usage: bash scripts/build-release.sh /absolute/output/path/outside/the/source" >&2
  exit 2
fi
if [[ -n "$(git status --porcelain)" || -e "$1" ]]; then
  echo "Build from a clean checkout into a new output directory." >&2
  exit 2
fi

output="$1"
version="$(node -p 'require("./package.json").version')"
runtime="$output/newma-policy-native-$version"
mkdir -p "$runtime/integrations/newma-desk"
npm ci --ignore-scripts --no-audit --no-fund
npm run build:standalone -- --outDir "$runtime/dist"
uv build --project backend --python 3.12 --out-dir "$output"
npm pack --ignore-scripts --pack-destination "$output" ./hosts/dsh
cp "$output"/newma_policy_analysis-*.whl "$runtime/"
cp LICENSE project-export.json "$runtime/"
cp integrations/newma-desk/manifests.json "$runtime/integrations/newma-desk/"
cp scripts/native-release-readme.md "$runtime/README.md"

(
  cd "$output"
  zip -q -r "$(basename "$runtime").zip" "$(basename "$runtime")"
  shasum -a 256 ./*.whl ./*.tar.gz ./*.tgz ./*.zip > SHA256SUMS
)
