#!/bin/bash
exec > /diag.txt 2>&1
set -x
SKILL_REF=0aea50274be6cb2b799a3a4e28ba7c680b8d8d8a
echo "=== A) existe /app? ==="
ls -ld /app; echo "APP_LS_EXIT=$?"
echo
echo "=== B) fetch+checkout ==="
rm -rf /tmp/skill-src
git init -q /tmp/skill-src
cd /tmp/skill-src || exit 9
git remote add origin https://github.com/kaomei/stickman-video-director.git
git config core.sparseCheckout true
echo "skills/" > .git/info/sparse-checkout
git fetch --depth 1 --filter=blob:none origin "$SKILL_REF" >/dev/null 2>&1; echo "FETCH_EXIT=$?"
git checkout -q FETCH_HEAD 2>&1; echo "CHECKOUT_EXIT=$?"
echo
echo "=== C) cp EXACTAMENTE como el Dockerfile (sin mkdir) ==="
cp -r skills/directing-stickman-videos /app/skill 2>&1; echo "CP_SIN_MKDIR_EXIT=$?"
ls -ld /app /app/skill 2>&1
echo
echo "=== D) cp con mkdir -p /app ==="
mkdir -p /app
cp -r skills/directing-stickman-videos /app/skill 2>&1; echo "CP_CON_MKDIR_EXIT=$?"
du -sh /app/skill 2>&1
echo
echo "=== E) npm ci en la skill ==="
cd /app/skill && time npm ci --omit=dev --no-audit --no-fund 2>&1 | tail -25; echo "NPM_EXIT=$?"
du -sh /app/skill/node_modules 2>&1
echo "=== FIN ==="
