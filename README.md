# stickman-render-worker

Worker de render para la skill **B2 (directing-stickman-videos)**. Reutiliza su
motor gráfico (`scripts/autopilot-render.mjs`, función `painter`) y reparte el
rango `0..N-1` de fotogramas en **K procesos** que pintan y codifican en
paralelo; después concatena y mezcla el audio con ffmpeg.

Tres modos, mismo motor:

| Modo | Uso |
| --- | --- |
| `serve` | HTTP mínimo para Dokploy / VPS sin SSH (ZIP → MP4) |
| `loop` | Cola por volúmenes `inbox/ → outbox/` |
| `render` | CLI puntual sobre una carpeta de proyecto |

## Requisitos

- Node.js ≥ 20
- ffmpeg y ffprobe en `PATH`
- La skill instalada (o `SKILL_ROOT` apuntando a ella) con `@napi-rs/canvas` y
  `sharp` instalados (`npm install` dentro de la skill)

Local (Windows/Linux):

```bash
node worker.mjs doctor
node worker.mjs render ./mi-proyecto --out ./salida --workers 4
```

## Docker (VPS)

El `Dockerfile` es autocontenido: parte de `node:22-bookworm`, instala ffmpeg y
Chromium (`npx playwright install --with-deps chromium`), clona la skill pública
en un commit fijado (`SKILL_REF`) e instala sus dependencias. En runtime no
necesita red.

```bash
./build-image.sh                 # docker build -t stickman-render-worker:latest .
# o:
docker build -t stickman-render-worker:latest .
```

```bash
docker run -d --name stickman-render \
  -p 8787:8787 \
  -e RENDER_TOKEN=cambia-esto \
  -e JOBS=3 -e WORKERS=8 \
  -v /srv/stickman/work:/data/work \
  -v /srv/stickman/inbox:/data/inbox \
  -v /srv/stickman/outbox:/data/outbox \
  stickman-render-worker:latest
```

El contenedor arranca en `serve` por defecto (puerto `8787`, `EXPOSE 8787`).
Los volúmenes montados deben ser escribibles por el UID `10001` (usuario
`worker`). También acepta `loop` o `render` como comando:

```bash
docker run ... stickman-render-worker:latest loop --interval 10
```

## Modo HTTP (`serve`)

```bash
RENDER_TOKEN=secreto node worker.mjs serve --port 8787 --jobs 3
```

| Método | Ruta | Descripción |
| --- | --- | --- |
| `GET` | `/health` | node, ffmpeg, ffprobe, canvas, sharp, fuentes, carga y cola. **No requiere token.** |
| `POST` | `/render` | Sube un ZIP del proyecto y responde `202 {"id":...}` de inmediato. Acepta `multipart/form-data` (campo de archivo) o body `application/zip`. |
| `GET` | `/status/<id>` | Estado (`queued/running/complete/failed`), fase y progreso (`frames_done/frames_total/percent`). |
| `GET` | `/out/<id>.mp4` | Sirve el MP4 terminado (soporta `Range`). |
| `GET` | `/jobs` | Lista de trabajos en memoria. |

El ZIP debe contener `project.json` (en la raíz o en una única carpeta). Los
assets del proyecto se resuelven relativos a ese `project.json`.

```bash
# health (sin token)
curl -s http://vps:8787/health | jq

# subida binaria
ID=$(curl -s -X POST \
  -H "x-render-token: $RENDER_TOKEN" \
  -H "Content-Type: application/zip" \
  --data-binary @proyecto.zip \
  http://vps:8787/render | jq -r .id)

# o multipart
curl -s -X POST -H "x-render-token: $RENDER_TOKEN" \
  -F "file=@proyecto.zip" http://vps:8787/render

# estado
curl -s -H "x-render-token: $RENDER_TOKEN" http://vps:8787/status/$ID | jq

# descarga
curl -H "x-render-token: $RENDER_TOKEN" -o film.mp4 http://vps:8787/out/$ID.mp4
```

### Autenticación

- Todas las rutas salvo `/health` exigen `x-render-token`.
- Si `RENDER_TOKEN` no está definida, solo `/health` responde (el resto da 503).
- Token incorrecto o ausente: 401 (comparación en tiempo constante).

### Cola y concurrencia

- `JOBS` (por defecto 3): trabajos simultáneos.
- `WORKERS` (por defecto `min(8, núcleos-2)`): presupuesto total de procesos de
  fotogramas. Se reparte entre los jobs: `WORKERS_PER_JOB` o
  `max(1, floor(WORKERS / JOBS))`.
- Cada job divide sus fotogramas en K trozos contiguos, lanza K procesos
  (`render-chunk.mjs`) y concatena con ffmpeg (`-c copy`, con fallback a
  recodificación si los chunks no enlazan).
- Los estados se persisten en `WORK_DIR/<id>/job.json`. Si el contenedor
  reinicia, los jobs que estaban `running/queued` aparecen como `failed`.
- No hay cancelación ni reintento automático (MVP).

## Modo volúmenes (`loop`)

```
inbox/<trabajo>/project.json + assets
work/...                      (chunks y estado, reanudable con RESUME=1)
outbox/<trabajo>.mp4
outbox/<trabajo>.json         (estado, hashes, tiempos)
outbox/<trabajo>.srt|.vtt
```

```bash
INBOX_DIR=/data/inbox OUTBOX_DIR=/data/outbox WORK_DIR=/data/work \
  node worker.mjs loop --interval 10
```

## Variables

| Variable | Default | Uso |
| --- | --- | --- |
| `RENDER_TOKEN` | — | Token de `serve`. Sin él solo funciona `/health`. |
| `PORT` | `8787` | Puerto HTTP. |
| `JOBS` | `3` | Jobs HTTP simultáneos. |
| `WORKERS` | `min(8, núcleos-2)` | Procesos de fotogramas por render (presupuesto total en serve). |
| `WORKERS_PER_JOB` | `WORKERS / JOBS` | Override de procesos por job HTTP. |
| `RESUME` | `0` | Reutiliza chunks válidos de `work/`. |
| `CRF` | `20` | Calidad x264 (igual que la skill). |
| `PRESET` | `fast` | Preset x264 de los chunks. |
| `THREADS` | auto | Hilos x264 por chunk (si se quiere fijar). |
| `INBOX_DIR` / `OUTBOX_DIR` / `WORK_DIR` | `./inbox` etc. | Volúmenes del modo `loop`. |
| `MAX_UPLOAD_MB` | `512` | Límite del ZIP subido (se bufferiza en memoria). |
| `MAX_UNCOMPRESSED_MB` | `4096` | Límite del ZIP descomprimido. |
| `SKILL_ROOT` | autodetecta | Ruta de la skill instalada. |

## Qué se reutiliza de la skill

- `loadProject()`: valida el manifiesto, resuelve assets, calcula duración,
  fingerprint y planos de retrato.
- `painter()`: pinta cada fotograma (RGBA) con el motor original. **No se
  reescribe el motor gráfico.**
- `appendAudioTracks()`: mezcla ambience/diálogo/SFX de archivo cuando existen.

El worker añade: reparto por rangos, procesos, concatenación, remux de narración
+ música, subtítulos `.srt/.vtt` y estado JSON. No ejecuta los gates de
preview/approve/revisión visual de la skill; es un renderer técnico.

## Verificación realizada (Windows, 4 vCPU, host compartido)

- `node worker.mjs doctor`: `node, ffmpeg, ffprobe, canvas, sharp, fonts = true`.
- Fixture B2 9:16 de 4 s (720×1280, 30 fps, 120 frames), `validate` de la skill:
  `valid: true`, `portrait: bounded_diagnostic_pass`.
- CLI `--workers 2` (default local): **2,8–3,3 s** total, ~1,7–2,1 s de chunks.
  MP4: 720×1280, 30 fps, **4,000 s**, 120 frames, H.264 + AAC, 126.893 bytes.
- HTTP `POST /render` (ZIP binario) → job completo en **2,80 s** con 2 workers
  (4,2 s en una corrida con el host más cargado); descarga y `ffprobe`
  idénticos (720×1280, 30 fps, 4,000 s, 120 frames).
- HTTP `POST /render` multipart → completo, mismo resultado.
- Benchmark 24 s (720 frames): K=1 **17,9 s** total (12,0 s de chunks),
  K=4 **13,4 s** total (8,7 s de chunks) → 1,38× en este host de 4 vCPU.
  Coste de pintado ≈ 9–10 ms/fotograma a 720×1280.
- Concurrencia `JOBS=2`: 2 jobs `running` + 1 `queued`, los tres terminan y
  descargan MP4 válidos de 4,000 s.
- `RENDER_TOKEN` ausente: `/health` 200; `/render` y `/status` 503.
- ZIP con carpeta raíz (`b2-minimo/project.json`) → render OK. ZIP con entrada
  `../evil.txt` → HTTP 400 y nada se escribe fuera de `work/`.
- Docker local no disponible en esta máquina; la imagen no se construyó aquí.
  El Dockerfile se validó contra el repo público (commit `0aea502…`), cuya
  skill es idéntica byte a byte a la instalada.

Para extrapolar en el VPS de 18 núcleos: el coste dominante es pintar
(~9–10 ms/fotograma) y codificar x264. Con `WORKERS=8` y `JOBS=3` se usan 2
procesos por job; un film de 60 s (1.800 frames) son ~18 s de CPU de pintado
repartidos entre los workers, más la codificación.

## Límites conocidos

- SFX sintéticos de la skill (`tap/paper/pop/chime/jingle`) no se generan: el
  worker mezcla narración, música, ambience, diálogo y SFX de archivo. Si el
  proyecto los usa, falla con un mensaje claro (o `ALLOW_UNSUPPORTED_SFX=1`
  para omitirlos). Para producciones completas con SFX sintéticos, usar el
  `render` de la skill.
- No se ejecutan los gates de aprobación/revisión de la skill; el MP4 es un
  render técnico.
- ZIP64 no soportado; el ZIP se carga en memoria (512 MB por defecto).
- Un reinicio del contenedor pierde la cola en memoria (los estados quedan en
  disco y los jobs en curso se marcan `failed`).
- Sin endpoint de cancelación ni limpieza automática de `work/`.
