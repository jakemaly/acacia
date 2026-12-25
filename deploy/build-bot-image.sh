#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_dir"

if [[ $# -gt 1 || ( $# -eq 1 && "$1" != '--ensure' ) ]]; then
  printf 'Usage: %s [--ensure]\n' "$0" >&2
  exit 2
fi

exec 9< "$repo_dir/deploy/build-bot-image.sh"
flock -x 9
if [[ "${1:-}" == '--ensure' ]] && docker image inspect minecraft-mine-ai:acacia-fork-compat >/dev/null 2>&1; then
  exit 0
fi
commit="$(git rev-parse HEAD)"
files=(Dockerfile inside.mjs viewer.mjs recording.mjs native-camera.mjs native-camera.py
  native-camera-assets.py viewer.patch viewer-package.json viewer-package-lock.json)
paths=("${files[@]/#/deploy/}")
working_tree=clean
if [[ -n "$(git status --porcelain --untracked-files=all -- mine-ai-mcp "${paths[@]}")" ]]; then
  working_tree=dirty
fi

context="$(mktemp -d "${TMPDIR:-/tmp}/acacia-bot-build.XXXXXX")"
trap 'rm -rf -- "$context"' EXIT
mkdir -p "$context/deploy/mine-ai-source"
for file in "${files[@]}"; do
  cp -- "deploy/$file" "$context/deploy/$file"
done

git ls-files -co --exclude-standard -z -- mine-ai-mcp \
  | while IFS= read -r -d '' file; do
      if [[ -e "$file" || -L "$file" ]]; then printf '%s\0' "$file"; fi
    done \
  | tar --create --file="$context/source.tar" --null --files-from=- --transform='s,^mine-ai-mcp/,,'
source_digest="$(sha256sum "$context/source.tar" | cut -d ' ' -f 1)"
tar --extract --file="$context/source.tar" --directory="$context/deploy/mine-ai-source"
rm "$context/source.tar"
printf '%s\n' "$commit" > "$context/deploy/mine-ai-source.commit"

image_tag="${MINE_AI_IMAGE_TAG:-minecraft-mine-ai:acacia-fork-compat}"
temporary_tag="minecraft-mine-ai:build-$$"
previous_image="$(docker image inspect --format '{{.Id}}' "$image_tag" 2>/dev/null || true)"
docker build \
  --build-arg "MINE_AI_FORK_REPOSITORY=https://github.com/jakemaly/acacia" \
  --build-arg "MINE_AI_FORK_COMMIT=$commit" \
  --build-arg "MINE_AI_FORK_WORKING_TREE=$working_tree" \
  --build-arg "ACACIA_SOURCE_COMMIT=$commit" \
  --build-arg "ACACIA_SOURCE_WORKING_TREE=$working_tree" \
  --build-arg "ACACIA_SOURCE_DIGEST=$source_digest" \
  --file "$context/deploy/Dockerfile" --tag "$temporary_tag" "$context"
if [[ -z "${MINE_AI_IMAGE_TAG:-}" && "$previous_image" =~ ^sha256:[a-f0-9]{64}$ ]]; then
  docker tag "$previous_image" minecraft-mine-ai:previous
fi
docker tag "$temporary_tag" "$image_tag"
docker image rm "$temporary_tag"
docker image inspect --format 'image={{.Id}} revision={{index .Config.Labels "org.opencontainers.image.acacia-revision"}} working-tree={{index .Config.Labels "org.opencontainers.image.acacia-working-tree"}}' "$image_tag"
