# syntax=docker/dockerfile:1.6
# Self-contained image: clones the public B2 skill at a pinned commit and copies
# this worker repository. Build with: ./build-image.sh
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

# Chromium + its shared libraries are baked into the base image (offline runtime).

# Self-contained: fetch the public B2 skill (MIT) at a pinned commit.
# /app does NOT exist in the base image: create it before the copy. Without
# mkdir the build always dies with "cp: cannot create directory '/app/skill':
# No such file or directory" right after the ~25s checkout.
ARG SKILL_REF=0aea50274be6cb2b799a3a4e28ba7c680b8d8d8a
RUN mkdir -p /app \
 && git init -q /tmp/skill-src \
 && cd /tmp/skill-src \
 && git remote add origin https://github.com/kaomei/stickman-video-director.git \
 && git config core.sparseCheckout true \
 && echo "skills/" > .git/info/sparse-checkout \
 && git fetch --depth 1 --filter=blob:none origin "$SKILL_REF" \
 && git checkout -q FETCH_HEAD \
 && cp -r skills/directing-stickman-videos /app/skill \
 && rm -rf /tmp/skill-src

WORKDIR /app/skill
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Worker code lives at the root of this repository.
COPY . /app/worker/
RUN rm -rf /app/worker/node_modules /app/worker/work /app/worker/out-test

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin worker \
 && mkdir -p /data/inbox /data/outbox /data/work \
 && chown -R worker:worker /data

USER worker

VOLUME ["/data/inbox", "/data/outbox", "/data/work"]
EXPOSE 8787
WORKDIR /app/worker

HEALTHCHECK --interval=2m --timeout=15s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["node", "/app/worker/worker.mjs"]
CMD ["serve", "--port", "8787"]
