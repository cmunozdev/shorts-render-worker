# syntax=docker/dockerfile:1.6
# Build context is prepared by build-image.sh: it contains ./skill and ./worker.
FROM node:22-bookworm

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    SKILL_ROOT=/app/skill \
    INBOX_DIR=/data/inbox \
    OUTBOX_DIR=/data/outbox \
    WORK_DIR=/data/work \
    WORKERS=8 \
    RESUME=0 \
    CRF=20 \
    PRESET=fast

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

# Chromium + its shared libraries are baked into the image so runtime is offline.
RUN npx --yes playwright@1.49.0 install --with-deps chromium \
 && chmod -R a+rX /ms-playwright \
 && rm -rf /root/.npm /root/.cache

WORKDIR /app/skill
COPY skill/package.json skill/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY skill/ /app/skill/
COPY worker/ /app/worker/

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin worker \
 && mkdir -p /data/inbox /data/outbox /data/work \
 && chown -R worker:worker /data \
 && chmod -R a-w /app/skill

USER worker

VOLUME ["/data/inbox", "/data/outbox", "/data/work"]
WORKDIR /app/worker

HEALTHCHECK --interval=5m --timeout=30s --start-period=20s \
  CMD node /app/worker/worker.mjs doctor >/dev/null 2>&1 || exit 1

ENTRYPOINT ["node", "/app/worker/worker.mjs"]
CMD ["loop", "--interval", "10"]
