# syntax=docker/dockerfile:1.6
# Build context is prepared by build-image.sh: it contains ./skill and ./worker.
# Official Playwright image: Chromium + all its OS libraries are baked in,
# which removes the flakiest build step (apt + browser download).
FROM mcr.microsoft.com/playwright:v1.49.0-jammy

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    SKILL_ROOT=/app/skill \
    INBOX_DIR=/data/inbox \
    OUTBOX_DIR=/data/outbox \
    WORK_DIR=/data/work \
    WORKERS=8 \
    WORKERS_PER_JOB=0 \
    JOBS=3 \
    PORT=8787 \
    RESUME=0 \
    CRF=20 \
    PRESET=fast

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates git \
    fonts-dejavu-core fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*

# Self-contained: fetch the B2 skill (MIT, public) with a sparse clone.
RUN git clone --depth 1 --filter=blob:none --sparse \
      https://github.com/kaomei/stickman-video-director.git /tmp/skill-src \
 && cd /tmp/skill-src \
 && git sparse-checkout set skills \
 && cp -r skills/directing-stickman-videos /app/skill \
 && rm -rf /tmp/skill-src

WORKDIR /app/skill
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force

# Worker code lives at the root of this repository.
COPY . /app/worker/
RUN rm -rf /app/worker/node_modules /app/worker/work /app/worker/out-test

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
CMD ["serve", "--port", "8787"]
