#!/usr/bin/env bash
# Builds the worker image without copying the host's node_modules (Windows or
# Linux binaries) into the image. Run from anywhere:
#   SKILL_DIR=/opt/skills/directing-stickman-videos ./build-image.sh
set -euo pipefail
cd "$(dirname "$0")"

IMAGE="${IMAGE:-stickman-render-worker:latest}"
SKILL_DIR="${SKILL_DIR:-}"

if [ -z "$SKILL_DIR" ]; then
  for candidate in \
    "$HOME/.hermes/skills/creative/directing-stickman-videos" \
    "/opt/skills/directing-stickman-videos" \
    "/app/skill" \
    "D:/Hermes/skills/creative/directing-stickman-videos"; do
    if [ -f "$candidate/scripts/autopilot-render.mjs" ]; then SKILL_DIR="$candidate"; break; fi
  done
fi

if [ -z "$SKILL_DIR" ] || [ ! -f "$SKILL_DIR/scripts/autopilot-render.mjs" ]; then
  echo "SKILL_DIR not found. Set SKILL_DIR to the installed directing-stickman-videos folder." >&2
  exit 1
fi

command -v docker >/dev/null || { echo "docker is required" >&2; exit 1; }

echo "Skill: $SKILL_DIR"
echo "Image: $IMAGE"
rm -rf .build
mkdir -p .build/skill .build/worker
cp -a "$SKILL_DIR/." .build/skill/
rm -rf .build/skill/node_modules .build/skill/.git
cp Dockerfile .dockerignore .build/
cp worker.mjs render-chunk.mjs package.json .build/worker/

docker build -t "$IMAGE" .build

echo "Built $IMAGE"
echo "Example:"
echo "  docker run --rm -v \"/srv/stickman/inbox:/data/inbox\" -v \"/srv/stickman/outbox:/data/outbox\" -v \"/srv/stickman/work:/data/work\" -e WORKERS=8 $IMAGE"
