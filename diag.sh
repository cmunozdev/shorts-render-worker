#!/bin/bash
# Captura de diagnóstico del paso de git fallido. Todo va a /diag.txt
exec > /diag.txt 2>&1
set -x
echo "=== uname / recursos ==="
uname -a; nproc; free -m; df -h / /tmp /app 2>&1
echo
echo "=== fecha ==="
date -u
echo
echo "=== git version ==="
git --version
echo
echo "=== ls-remote (refs) ==="
git ls-remote https://github.com/kaomei/stickman-video-director.git 2>&1 | head -20
echo "LSREMOTE_EXIT=$?"
echo
echo "=== fetch exacto del Dockerfile (SHA + filter) ==="
SKILL_REF=0aea50274be6cb2b799a3a4e28ba7c680b8d8d8a
rm -rf /tmp/skill-src
git init -q /tmp/skill-src; echo "INIT_EXIT=$?"
cd /tmp/skill-src || exit 9
git remote add origin https://github.com/kaomei/stickman-video-director.git
git config core.sparseCheckout true
echo "skills/" > .git/info/sparse-checkout
time git fetch --depth 1 --filter=blob:none origin "$SKILL_REF"
echo "FETCH_EXIT=$?"
echo
echo "=== checkout ==="
time git checkout -q FETCH_HEAD
echo "CHECKOUT_EXIT=$?"
echo
echo "=== contenido ==="
ls -la /tmp/skill-src 2>&1
ls -la /tmp/skill-src/skills 2>&1 | head
du -sh /tmp/skill-src 2>&1
echo
echo "=== cp ==="
mkdir -p /app
cp -r skills/directing-stickman-videos /app/skill 2>&1
echo "CP_EXIT=$?"
du -sh /app/skill 2>&1
ls -la /app/skill 2>&1 | head -20
echo
echo "=== fin ==="
