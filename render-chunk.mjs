#!/usr/bin/env node
/**
 * One frame-range renderer. Runs in its own process and reuses the skill's
 * painter() unchanged. Writes a self-contained H.264 chunk (RGBA -> pipe).
 *
 * Internal CLI (called by worker.mjs):
 *   node render-chunk.mjs --skill DIR --project FILE --start N --end M --out FILE [--crf 20]
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {fileURLToPath, pathToFileURL} from 'node:url';

const args = process.argv.slice(2);
const option = (flag, fallback) => {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const skillRoot = option('--skill');
const projectFile = option('--project');
const start = Number(option('--start'));
const end = Number(option('--end'));
const out = option('--out');
const crf = String(option('--crf', '20'));
const preset = String(option('--preset', 'fast'));
const threads = Math.max(1, Number(option('--threads', '2')) || 1);

if (!skillRoot || !projectFile || !Number.isInteger(start) || !Number.isInteger(end) || !out || end <= start) {
  console.error('render-chunk: require --skill, --project, --start <int>, --end <int> (end > start), --out');
  process.exit(2);
}

const importSkill = file => import(pathToFileURL(path.join(skillRoot, 'scripts', file)).href);
const {loadProject, FFMPEG} = await importSkill('autopilot-core.mjs');
const {painter} = await importSkill('autopilot-render.mjs');

const project = loadProject(projectFile);
const total = end - start;
const frame = await painter(project, {boundedAssets: true});
const ffmpeg = spawn(FFMPEG, [
  '-v', 'error', '-y',
  '-f', 'rawvideo', '-pixel_format', 'rgba',
  '-video_size', `${project.width}x${project.height}`,
  '-framerate', String(project.fps),
  '-i', 'pipe:0',
  '-an', '-c:v', 'libx264', '-preset', preset, '-crf', crf,
  '-threads', String(threads),
  '-pix_fmt', 'yuv420p', '-g', String(Math.max(1, project.fps * 2)), '-keyint_min', String(Math.max(1, project.fps * 2)), '-sc_threshold', '0',
  out,
], {stdio: ['pipe', 'ignore', 'pipe']});

let stderr = '';
ffmpeg.stderr.on('data', buffer => { stderr = (stderr + buffer.toString()).slice(-4000); });
ffmpeg.stdin.on('error', () => {});
const completion = new Promise((resolve, reject) => {
  ffmpeg.on('error', reject);
  ffmpeg.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg chunk encode failed (${code}): ${stderr}`)));
});
completion.catch(() => {});

let written = 0;
let paintMs = 0;
let writeWaitMs = 0;
try {
  for (let index = start; index < end; index++) {
    const time = index / project.fps;
    const paintStart = performance.now();
    await frame.prepare?.([time]);
    const data = frame(time).data();
    paintMs += performance.now() - paintStart;
    if (!ffmpeg.stdin.write(data)) {
      const waitStart = performance.now();
      await Promise.race([once(ffmpeg.stdin, 'drain'), completion.then(() => { throw new Error('encoder closed early'); })]);
      writeWaitMs += performance.now() - waitStart;
    }
    written++;
    if (written % 15 === 0 || written === total) {
      process.stdout.write(JSON.stringify({type: 'progress', frame: written, total, start, end}) + '\n');
    }
  }
  ffmpeg.stdin.end();
  await completion;
  fs.writeFileSync(out + '.frames.json', JSON.stringify({start, end, frames: written, width: project.width, height: project.height, fps: project.fps, preset, crf, paintMs: Math.round(paintMs), writeWaitMs: Math.round(writeWaitMs)}) + '\n');
  process.stdout.write(JSON.stringify({type: 'done', start, end, frames: written, out, paintMs: Math.round(paintMs), writeWaitMs: Math.round(writeWaitMs)}) + '\n');
} catch (error) {
  ffmpeg.kill();
  await completion.catch(() => {});
  console.error(error.message);
  process.exit(1);
}
