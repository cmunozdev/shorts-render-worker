#!/usr/bin/env bash
# The Dockerfile is self-contained: it clones the public B2 skill repo and
# copies this worker repository. No local skill copy is needed.
set -euo pipefail
cd "$(dirname "$0")"

IMAGE="${IMAGE:-stickman-render-worker:latest}"
command -v docker >/dev/null || { echo "docker is required" >&2; exit 1; }

docker build -t "$IMAGE" .

echo "Built $IMAGE"
echo "Example:"
echo "  docker run --rm -p 8787:8787 -e RENDER_TOKEN=change-me \\"
echo "    -v \"/srv/stickman/work:/data/work\" \\"
echo "    -v \"/srv/stickman/inbox:/data/inbox\" \\"
echo "    -v \"/srv/stickman/outbox:/data/outbox\" $IMAGE"
