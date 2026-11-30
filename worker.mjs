#!/usr/bin/env node
/**
 * stickman-render-worker
 * ----------------------
 * Volume-driven render worker for the installed "directing-stickman-videos"
 * (B2) skill. It reuses the skill's painter (autopilot-render.mjs) as the
 * graphic engine, splits the 0..N-1 frame range into K contiguous chunks and
 * runs K Node processes in parallel, then concatenates and muxes with ffmpeg.
 *
 * No HTTP, no external queue: inbox/ -> work/ -> outbox/.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const WORKER_DIR = path.dirname(fileURLToPath(import.meta.url));
const CHUNK_SCRIPT = path.join(WORKER_DIR, 'render-chunk.mjs');
const SLUG = /[^A-Za-z0-9._-]+/g;

const argv = process.argv.slice(2);
const command = argv[0];
const option = (flag, fallback) => {
  const index = argv.indexOf(flag);
  return index >= 0 && argv[index + 1] !== undefined ? argv[index + 1] : fallback;
};
const flag = name => argv.includes(name);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function positionalAfter(name) {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  return argv.slice(index + 1).find(value => !value.startsWith('--')) || null;
}

function envDir(...names) {
  for (const name of names) if (process.env[name] && process.env[name].trim()) return path.resolve(process.env[name].trim());
  return null;
}

const INBOX = envDir('INBOX_DIR', 'INBOX') || path.resolve('inbox');
const OUTBOX = envDir('OUTBOX_DIR', 'OUTBOX') || path.resolve('outbox');
const WORK = envDir('WORK_DIR', 'WORK') || path.resolve('work');

function defaults() {
  const cpus = os.cpus().length || 1;
  const envWorkers = Number(process.env.WORKERS);
  return {
    workers: Number.isInteger(envWorkers) && envWorkers > 0 ? envWorkers : Math.max(1, Math.min(8, cpus - 2)),
    crf: process.env.CRF || '20',
    resume: process.env.RESUME === '1' || process.env.RESUME === 'true',
    cpus,
  };
}

function resolveSkillRoot(explicit) {
  const candidates = [
    explicit,
    process.env.SKILL_ROOT,
    path.join(WORKER_DIR, 'skill'),
    path.resolve(WORKER_DIR, '..', '..', '..', 'Hermes', 'skills', 'creative', 'directing-stickman-videos'),
    'D:/Hermes/skills/creative/directing-stickman-videos',
    path.join(os.homedir(), '.hermes', 'skills', 'creative', 'directing-stickman-videos'),
    '/app/skill',
  ].filter(Boolean);
  for (const candidate of candidates) {
    const root = path.resolve(candidate);
    if (fs.existsSync(path.join(root, 'scripts', 'autopilot-render.mjs')) && fs.existsSync(path.join(root, 'scripts', 'autopilot-core.mjs'))) return root;
  }
  throw new Error(`Skill not found. Set SKILL_ROOT or pass --skill <directing-stickman-videos>. Tried:\n  ${candidates.join('\n  ')}`);
}

async function skillModule(skillRoot, file) {
  return import(pathToFileURL(path.join(skillRoot, 'scripts', file)).href);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function saveJson(file, value) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function runCapture(exe, args, {timeout = 0} = {}) {
  const result = spawnSync(exe, args, {encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout});
  if (result.error) throw new Error(`${path.basename(exe)} failed: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${path.basename(exe)} exited ${result.status}: ${(result.stderr || '').slice(-2400)}`);
  return {stdout: result.stdout || '', stderr: result.stderr || ''};
}

function probeVideo(file, {countFrames = false} = {}) {
  const args = ['-v', 'error', '-select_streams', 'v:0'];
  if (countFrames) args.push('-count_frames');
  args.push('-show_entries', 'stream=width,height,avg_frame_rate,r_frame_rate,nb_frames,nb_read_frames,duration', '-show_entries', 'format=duration,size', '-of', 'json', file);
  return JSON.parse(runCapture(process.env.FFPROBE || 'ffprobe', args).stdout);
}

function videoSummary(file, {countFrames = false} = {}) {
  const info = probeVideo(file, {countFrames});
  const stream = info.streams?.[0] || {};
  const [num, den] = String(stream.avg_frame_rate || stream.r_frame_rate || '0/1').split('/').map(Number);
  return {
    width: stream.width,
    height: stream.height,
    fps: den ? Number((num / den).toFixed(4)) : null,
    frames: Number(stream.nb_read_frames ?? stream.nb_frames ?? 0) || null,
    duration: Number(info.format?.duration ?? stream.duration ?? 0) || null,
    size_bytes: Number(info.format?.size ?? 0) || null,
  };
}

function chunkPath(jobDir, index, start, end) {
  return path.join(jobDir, `chunk-${String(index).padStart(3, '0')}-${start}-${end}.mp4`);
}

function splitFrames(total, parts) {
  const base = Math.floor(total / parts);
  const extra = total % parts;
  const out = [];
  let start = 0;
  for (let i = 0; i < parts; i++) {
    const count = base + (i < extra ? 1 : 0);
    out.push({index: i, start, end: start + count, frames: count});
    start += count;
  }
  return out;
}

function ffmpeg(args) {
  return runCapture(process.env.FFMPEG || 'ffmpeg', args);
}

function spawnChunk({skillRoot, projectFile, start, end, out, crf, threads, onProgress}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      CHUNK_SCRIPT,
      '--skill', skillRoot,
      '--project', projectFile,
      '--start', String(start),
      '--end', String(end),
      '--out', out,
      '--crf', String(crf),
      '--threads', String(threads),
    ], {stdio: ['ignore', 'pipe', 'pipe']});
    let stdout = '';
    let stderr = '';
    let pending = '';
    let done = null;
    child.stdout.on('data', buffer => {
      const text = buffer.toString();
      stdout += text;
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const message = JSON.parse(line);
          if (message.type === 'progress') onProgress?.(message);
          if (message.type === 'done') done = message;
        } catch { /* keep raw */ }
      }
    });
    child.stderr.on('data', buffer => { stderr = (stderr + buffer.toString()).slice(-6000); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve({stdout, stderr, done});
      else reject(new Error(`chunk ${start}-${end} failed (${code}): ${(stderr || stdout).slice(-2400)}`));
    });
  });
}

async function checkChunk(file, meta, {fingerprint, start, end, preset, crf}) {
  if (!fs.existsSync(file) || !fs.existsSync(meta)) return false;
  const saved = readJson(meta);
  if (!saved || saved.fingerprint !== fingerprint || saved.start !== start || saved.end !== end) return false;
  if (saved.preset !== undefined && saved.preset !== preset) return false;
  if (saved.crf !== undefined && String(saved.crf) !== String(crf)) return false;
  try {
    const info = videoSummary(file);
    return info.frames === end - start;
  } catch { return false; }
}

function concatChunks(chunkFiles, jobDir, target, totalFrames, fps) {
  const list = path.join(jobDir, 'concat.txt');
  fs.writeFileSync(list, chunkFiles.map(file => `file '${file.replace(/'/g, "'\\''")}'`).join('\n') + '\n');
  const copyArgs = ['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-an', '-c', 'copy', '-movflags', '+faststart', target];
  try {
    ffmpeg(copyArgs);
    const info = videoSummary(target, {countFrames: true});
    if (info.frames === totalFrames && info.fps === Number(fps)) return {mode: 'copy', info};
  } catch { /* fall through to the re-encode path */ }
  // Timestamp/SPS mismatch between independently encoded chunks: rebuild the
  // video from the same ordered frame stream. Pixels stay identical; only the
  // container/encoder is redone.
  ffmpeg(['-v', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', list, '-an', '-c:v', 'libx264', '-preset', 'fast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps), '-movflags', '+faststart', target]);
  return {mode: 'reencode', info: videoSummary(target, {countFrames: true})};
}

async function muxAudio(p, videoIn, target, core, skillRoot) {
  const duration = p.duration;
  const args = ['-v', 'error', '-y', '-i', videoIn, '-i', p.voicePath];
  const filters = [];
  const mixes = [];
  const backgrounds = [];
  const trim = p.voiceTrimStart ? `atrim=start=${p.voiceTrimStart},asetpts=PTS-STARTPTS,` : '';
  filters.push(`[1:a]${trim}adelay=${Math.round(p.lead * 1000)}:all=1,apad,atrim=0:${duration},volume=1[voice]`);
  mixes.push('[voice]');
  let index = 2;
  if (p.music) {
    args.push('-stream_loop', '-1', '-i', core.mediaPath(p.base, p.music.path));
    filters.push(`[${index++}:a]volume=${p.music.gain}[music]`);
    backgrounds.push('[music]');
  }
  const unsupported = (p.sfx || []).filter(item => item.kind !== 'file');
  if (unsupported.length && process.env.ALLOW_UNSUPPORTED_SFX !== '1') {
    throw new Error(`Project uses skill-synthesised SFX (${[...new Set(unsupported.map(s => s.kind))].join(', ')}); this worker only mixes narration/music/ambience/dialogue/file SFX. Set ALLOW_UNSUPPORTED_SFX=1 to skip them or pre-mix the narration (voice.contains_sfx=true).`);
  }
  // Reuse the skill's own track wiring for ambience, dialogue and file SFX.
  const {appendAudioTracks} = await skillModule(skillRoot, 'b4-runtime.mjs');
  index = appendAudioTracks(p, args, filters, mixes, backgrounds, index);
  if (backgrounds.length) {
    filters.push(`${backgrounds.join('')}amix=inputs=${backgrounds.length}:normalize=0:duration=longest[background]`);
    mixes.push('[background]');
  }
  if (mixes.length > 1) filters.push(`${mixes.join('')}amix=inputs=${mixes.length}:normalize=0:duration=first,alimiter=limit=0.97:level=false:latency=true[a]`);
  args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', mixes.length > 1 ? '[a]' : '[voice]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', String(duration), '-movflags', '+faststart', target);
  ffmpeg(args);
}

function writeTextTracks(outBase, captions, duration) {
  const stamp = (seconds, vtt = false) => {
    const ms = Math.round(seconds * 1000);
    return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}:${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}${vtt ? '.' : ','}${String(ms % 1000).padStart(3, '0')}`;
  };
  const cues = captions.filter(cue => cue.start < duration).map(cue => ({...cue, end: Math.min(cue.end, duration)}));
  fs.writeFileSync(outBase + '.srt', cues.map((cue, i) => `${i + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text}\n`).join('\n'));
  fs.writeFileSync(outBase + '.vtt', 'WEBVTT\n\n' + cues.map(cue => `${stamp(cue.start, true)} --> ${stamp(cue.end, true)}\n${cue.text}\n`).join('\n'));
}

async function renderJob({projectFile, outDir, workers, resume, crf, preset, skillRoot, label, quiet = false, onEvent = () => {}}) {
  const startedAt = new Date();
  const started = Date.now();
  const core = await skillModule(skillRoot, 'autopilot-core.mjs');
  const file = fs.statSync(projectFile).isDirectory() ? path.join(projectFile, 'project.json') : projectFile;
  if (!fs.existsSync(file)) throw new Error(`project.json not found: ${file}`);
  const p = core.loadProject(file);
  const totalFrames = Math.ceil(p.duration * p.fps - 1e-6);
  if (!Number.isFinite(totalFrames) || totalFrames < 1) throw new Error('Project has no renderable frames');
  const cpuDefault = defaults().workers;
  const k = Math.max(1, Math.min(Number(workers) || cpuDefault, totalFrames));
  const threadsPerChunk = Number(process.env.THREADS) > 0 ? Number(process.env.THREADS) : Math.max(2, Math.min(8, Math.ceil((os.cpus().length || 1) * 1.5 / k)));
  const name = (label || path.basename(path.dirname(fs.realpathSync(file)))).replace(SLUG, '-').replace(/^-+|-+$/g, '') || 'film';
  const jobDir = path.join(WORK, `${name}-${p.fingerprint.slice(0, 10)}`);
  fs.mkdirSync(jobDir, {recursive: true});
  fs.mkdirSync(outDir, {recursive: true});
  const log = message => { if (!quiet) console.log(message); };

  log(`[worker] ${name}: ${p.width}x${p.height} @ ${p.fps}fps, ${totalFrames} frames (${p.duration.toFixed(3)}s), ${k} chunk process(es)`);
  onEvent({phase: 'start', frames: totalFrames, workers: k, width: p.width, height: p.height, fps: p.fps, duration: p.duration});
  const chunks = splitFrames(totalFrames, k);
  const chunkResults = new Array(chunks.length);
  const chunkStarted = Date.now();
  const liveFrames = new Map();
  let completedFrames = 0;

  await Promise.all(chunks.map(async chunk => {
    const target = chunkPath(jobDir, chunk.index, chunk.start, chunk.end);
    const meta = target.replace(/\.mp4$/, '.json');
    if (resume && await checkChunk(target, meta, {fingerprint: p.fingerprint, start: chunk.start, end: chunk.end, preset, crf})) {
      chunkResults[chunk.index] = {...chunk, file: target, ms: 0, reused: true};
      completedFrames += chunk.frames;
      onEvent({phase: 'render', chunk: chunk.index, frame: chunk.frames, chunk_total: chunk.frames, frames_done: completedFrames, frames_total: totalFrames, reused: true});
      log(`[chunk ${chunk.index + 1}/${k}] reused ${chunk.start}-${chunk.end - 1}`);
      return;
    }
    const begin = Date.now();
    let lastPercent = -1;
    const chunkRun = await spawnChunk({
      skillRoot, projectFile: fs.realpathSync(file), start: chunk.start, end: chunk.end, out: target, crf, preset, threads: threadsPerChunk,
      onProgress: message => {
        liveFrames.set(chunk.index, message.frame);
        let live = 0;
        for (const value of liveFrames.values()) live += value;
        onEvent({phase: 'render', chunk: chunk.index, frame: message.frame, chunk_total: message.total, frames_done: completedFrames + live, frames_total: totalFrames});
        const percent = Math.floor((message.frame / Math.max(1, message.total)) * 100);
        if (percent >= lastPercent + 25) { lastPercent = percent; log(`[chunk ${chunk.index + 1}/${k}] ${percent}% (${message.frame}/${message.total})`); }
      },
    });
    const ms = Date.now() - begin;
    const info = videoSummary(target);
    liveFrames.delete(chunk.index);
    completedFrames += chunk.frames;
    onEvent({phase: 'render', chunk: chunk.index, frame: chunk.frames, chunk_total: chunk.frames, frames_done: completedFrames, frames_total: totalFrames, chunk_ms: ms});
    saveJson(meta, {fingerprint: p.fingerprint, start: chunk.start, end: chunk.end, frames: chunk.frames, width: p.width, height: p.height, fps: p.fps, crf, preset, ms, paintMs: chunkRun.done?.paintMs ?? null, writeWaitMs: chunkRun.done?.writeWaitMs ?? null, createdAt: new Date().toISOString()});
    chunkResults[chunk.index] = {...chunk, file: target, ms, reused: false, paintMs: chunkRun.done?.paintMs ?? null, writeWaitMs: chunkRun.done?.writeWaitMs ?? null};
    log(`[chunk ${chunk.index + 1}/${k}] frames ${chunk.start}-${chunk.end - 1} done in ${(ms / 1000).toFixed(2)}s (${info.frames ?? '?'} frames)`);
  }));

  const renderMs = Date.now() - chunkStarted;
  log(`[worker] painting/encoding chunks: ${(renderMs / 1000).toFixed(2)}s`);
  onEvent({phase: 'concat', frames_done: totalFrames, frames_total: totalFrames, ms: renderMs});

  const videoOnly = path.join(jobDir, 'video-only.mp4');
  const concat = concatChunks(chunkResults.map(item => item.file), jobDir, videoOnly, totalFrames, p.fps);
  log(`[worker] concat ${concat.mode}: ${concat.info.frames} frames, ${concat.info.duration?.toFixed(3)}s`);

  const final = path.join(jobDir, 'film.mp4');
  onEvent({phase: 'mux', frames_done: totalFrames, frames_total: totalFrames});
  const hasExtraAudio = Boolean(p.music) || (p.sfx || []).some(item => item.kind === 'file') || (p.ambience || []).length > 0 || (p.dialogue || []).length > 0;
  if (hasExtraAudio) {
    await muxAudio(p, videoOnly, final, core, skillRoot);
    log('[worker] muxed narration + music/ambience/dialogue/file SFX');
  } else {
    ffmpeg(['-v', 'error', '-y', '-i', videoOnly, '-i', p.voicePath, '-filter_complex', `[1:a]atrim=start=${p.voiceTrimStart || 0},asetpts=PTS-STARTPTS,adelay=${Math.round(p.lead * 1000)}:all=1,apad,atrim=0:${p.duration}[a]`, '-map', '0:v:0', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', String(p.duration), '-movflags', '+faststart', final]);
  }

  const finalInfo = videoSummary(final);
  if (!finalInfo.frames) Object.assign(finalInfo, videoSummary(final, {countFrames: true}));
  if (finalInfo.frames !== totalFrames) throw new Error(`Assembled film has ${finalInfo.frames} frames, expected ${totalFrames}`);
  if (Math.abs((finalInfo.duration || 0) - p.duration) > 0.1) throw new Error(`Assembled film duration ${finalInfo.duration}s, expected ${p.duration.toFixed(3)}s`);

  const outVideo = path.join(outDir, `${name}.mp4`);
  const outStatus = path.join(outDir, `${name}.json`);
  fs.copyFileSync(final, outVideo + '.tmp');
  fs.renameSync(outVideo + '.tmp', outVideo);
  writeTextTracks(path.join(outDir, name), p.captions, p.duration);

  const status = {
    status: 'complete',
    job: name,
    project: fs.realpathSync(file),
    fingerprint: p.fingerprint,
    output: outVideo,
    output_sha256: sha256File(outVideo),
    width: finalInfo.width,
    height: finalInfo.height,
    fps: finalInfo.fps,
    duration: finalInfo.duration,
    frames: finalInfo.frames,
    workers: k,
    chunk_mode: concat.mode,
    chunks: chunkResults.map(item => ({index: item.index, start: item.start, end: item.end, frames: item.frames, ms: item.ms, paint_ms: item.paintMs ?? null, write_wait_ms: item.writeWaitMs ?? null, reused: Boolean(item.reused)})),
    timings_ms: {chunks: renderMs, total: Date.now() - started},
    engine: {skill_root: skillRoot, renderer: 'autopilot-render.mjs painter', concat: concat.mode, preset, crf, threads_per_chunk: threadsPerChunk},
    audio: {voice: p.voicePath, music: Boolean(p.music), file_sfx: (p.sfx || []).filter(item => item.kind === 'file').length, ambience: (p.ambience || []).length, dialogue: (p.dialogue || []).length},
    started_at: startedAt.toISOString(),
    finished_at: new Date().toISOString(),
  };
  saveJson(outStatus, status);
  onEvent({phase: 'complete', frames_done: totalFrames, frames_total: totalFrames, output: outVideo, ms: Date.now() - started});
  log(`[worker] OK ${outVideo} (${(finalInfo.size_bytes / 1024 / 1024).toFixed(2)} MB, ${finalInfo.duration?.toFixed(3)}s, ${finalInfo.frames} frames) in ${((Date.now() - started) / 1000).toFixed(2)}s`);
  if (!quiet) console.log(JSON.stringify(status, null, 2));
  return status;
}

async function collectChecks(skillRoot) {
  const checks = {};
  const details = {};
  const major = Number(process.versions.node.split('.')[0]);
  checks.node = major >= 20;
  details.node = process.version;
  for (const [name, exe] of [['ffmpeg', process.env.FFMPEG || 'ffmpeg'], ['ffprobe', process.env.FFPROBE || 'ffprobe']]) {
    try {
      const {stdout} = runCapture(exe, ['-version']);
      checks[name] = true;
      details[name] = stdout.split('\n')[0];
    } catch (error) { checks[name] = false; details[name] = error.message.split('\n')[0]; }
  }
  const req = createRequire(path.join(skillRoot, 'package.json'));
  for (const name of ['@napi-rs/canvas', 'sharp']) {
    try {
      const resolved = req.resolve(name);
      await import(pathToFileURL(resolved).href);
      checks[name === '@napi-rs/canvas' ? 'canvas' : name] = true;
      details[name] = resolved;
    } catch (error) {
      checks[name === '@napi-rs/canvas' ? 'canvas' : name] = false;
      details[name] = error.message.split('\n')[0];
    }
  }
  checks.fonts = ['Caveat.ttf', 'NotoSans.ttf', 'Nunito.ttf'].every(font => {
    const file = path.join(skillRoot, 'assets', 'fonts', font);
    try { return fs.statSync(file).size > 10000; } catch { return false; }
  });
  details.skill_root = skillRoot;
  details.cpus = os.cpus().length;
  details.default_workers = defaults().workers;
  return {checks, details, ok: Object.values(checks).every(Boolean), skill_root: skillRoot, cpus: os.cpus().length, default_workers: defaults().workers};
}

async function doctor(skillRoot) {
  const result = await collectChecks(skillRoot);
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
  return result;
}

async function loop({intervalSeconds, once, workers, resume, crf, preset, skillRoot}) {
  fs.mkdirSync(INBOX, {recursive: true});
  fs.mkdirSync(OUTBOX, {recursive: true});
  fs.mkdirSync(WORK, {recursive: true});
  console.log(`[worker] loop inbox=${INBOX} outbox=${OUTBOX} work=${WORK} interval=${intervalSeconds}s workers=${workers}`);
  for (;;) {
    const entries = fs.readdirSync(INBOX, {withFileTypes: true}).filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name));
    let processed = 0;
    for (const entry of entries) {
      const source = path.join(INBOX, entry.name);
      const projectFile = path.join(source, 'project.json');
      if (!fs.existsSync(projectFile)) { console.log(`[worker] skip ${entry.name}: no project.json`); continue; }
      const claim = path.join(WORK, 'jobs', `${entry.name}-${Date.now()}`);
      fs.mkdirSync(path.dirname(claim), {recursive: true});
      try {
        try { fs.renameSync(source, claim); }
        catch { fs.cpSync(source, claim, {recursive: true}); fs.rmSync(source, {recursive: true, force: true}); }
      } catch (error) { console.error(`[worker] cannot claim ${entry.name}: ${error.message}`); continue; }
      console.log(`[worker] claimed ${entry.name}`);
      try {
        await renderJob({projectFile: path.join(claim, 'project.json'), outDir: OUTBOX, workers, resume, crf, preset, skillRoot, label: entry.name, quiet: false});
      } catch (error) {
        console.error(`[worker] job ${entry.name} failed: ${error.message}`);
        const status = {status: 'failed', job: entry.name, error: error.message, finished_at: new Date().toISOString()};
        saveJson(path.join(OUTBOX, `${entry.name}.json`), status);
        const failed = path.join(WORK, 'failed', `${entry.name}-${Date.now()}`);
        fs.mkdirSync(path.dirname(failed), {recursive: true});
        try { fs.renameSync(claim, failed); } catch { /* leave it in work/jobs */ }
      }
      processed++;
      if (once) return;
    }
    if (once) return;
    await sleep(intervalSeconds * 1000);
  }
}

function usage() {
  console.log(`stickman-render-worker

  node worker.mjs doctor [--skill DIR]
  node worker.mjs render <project-dir|project.json> --out <dir> [--workers K] [--resume] [--crf 20] [--preset fast] [--skill DIR]
  node worker.mjs loop [--interval 10] [--once] [--workers K] [--resume] [--crf 20] [--preset fast] [--skill DIR]
  node worker.mjs serve [--port 8787] [--jobs 3] [--workers-per-job K] [--preset fast] [--skill DIR]

Volumes (loop): INBOX_DIR, OUTBOX_DIR, WORK_DIR (defaults ./inbox ./outbox ./work)
Serve: RENDER_TOKEN (required), JOBS=3, WORKERS_PER_JOB, MAX_UPLOAD_MB=512
Tuning: WORKERS (default min(8, cores-2)), RESUME=1, CRF=20, PRESET=fast, THREADS, SKILL_ROOT, FFMPEG, FFPROBE`);
}

async function main() {
  if (!command || command === '--help' || command === '-h' || command === 'help') { usage(); return; }
  const skillRoot = resolveSkillRoot(option('--skill', null));
  if (command === 'doctor') { await doctor(skillRoot); return; }
  const settings = defaults();
  const workers = option('--workers', settings.workers);
  const resume = flag('--resume') || settings.resume;
  const crf = option('--crf', settings.crf);
  const preset = option('--preset', process.env.PRESET || 'fast');
  if (command === 'render') {
    const project = positionalAfter('render');
    if (!project) throw new Error('render requires <project-dir|project.json>');
    const out = option('--out', null);
    if (!out) throw new Error('render requires --out <dir>');
    await renderJob({projectFile: path.resolve(project), outDir: path.resolve(out), workers, resume, crf, preset, skillRoot});
    return;
  }
  if (command === 'loop') {
    const intervalSeconds = Number(option('--interval', process.env.INTERVAL || 10));
    if (!Number.isFinite(intervalSeconds) || intervalSeconds < 1) throw new Error('--interval must be >= 1 second');
    await loop({intervalSeconds, once: flag('--once'), workers, resume, crf, preset, skillRoot});
    return;
  }
  if (command === 'serve') {
    const port = Number(option('--port', process.env.PORT || 8787));
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('--port must be 1..65535');
    const jobsLimit = Number(option('--jobs', process.env.JOBS || 3));
    if (!Number.isInteger(jobsLimit) || jobsLimit < 1) throw new Error('--jobs must be >= 1');
    const perJob = Number(option('--workers-per-job', process.env.WORKERS_PER_JOB || 0)) || Math.max(1, Math.floor(settings.workers / jobsLimit));
    const {startServer} = await import('./http-server.mjs');
    await startServer({
      port,
      host: option('--host', process.env.HOST || '0.0.0.0'),
      workDir: WORK,
      jobsLimit,
      workersPerJob: Math.min(perJob, settings.workers),
      crf,
      preset,
      skillRoot,
      renderJob,
      collectChecks,
      token: process.env.RENDER_TOKEN,
      maxUploadMb: Number(process.env.MAX_UPLOAD_MB || 512),
      maxUncompressedMb: Number(process.env.MAX_UNCOMPRESSED_MB || 4096),
    });
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

main().catch(error => {
  console.error(`worker: ${error.message}`);
  process.exitCode = 1;
});
