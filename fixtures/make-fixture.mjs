#!/usr/bin/env node
/**
 * Builds the minimal 4 s B2 9:16 fixture used by the worker acceptance run.
 * Run: node make-fixture.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SKILL = process.env.SKILL_ROOT || 'D:/Hermes/skills/creative/directing-stickman-videos';
const req = createRequire(path.join(SKILL, 'package.json'));
const sharp = (await import(pathToFileURL(req.resolve('sharp')).href)).default;

const dir = path.join(here, 'b2-minimo');
fs.mkdirSync(dir, {recursive: true});

const paper = '#f4f0e5';
const ink = '#2f2a24';
const bg1 = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="1280">
  <rect width="720" height="1280" fill="${paper}"/>
  <circle cx="120" cy="180" r="190" fill="#ecdfc8" opacity="0.75"/>
  <path d="M-20 980 Q 180 930 360 985 T 760 960" fill="none" stroke="#d8c9ad" stroke-width="5"/>
  <rect x="420" y="260" width="240" height="300" rx="18" fill="#c9d9d2" stroke="${ink}" stroke-width="4" transform="rotate(-2 540 410)"/>
  <path d="M540 265 v292 M424 410 h232" stroke="${ink}" stroke-width="3" opacity="0.65"/>
  <path d="M80 1140 q 40 -26 88 -6 q 44 20 92 2" fill="none" stroke="#9fb7a7" stroke-width="6" stroke-linecap="round"/>
</svg>`;
const bg2 = `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="1280">
  <rect width="720" height="1280" fill="${paper}"/>
  <circle cx="600" cy="230" r="120" fill="#f0d59a" opacity="0.8"/>
  <path d="M70 1040 q 120 -40 240 0 t 300 -10" fill="none" stroke="#cdbb9b" stroke-width="5"/>
  <rect x="80" y="300" width="230" height="260" rx="16" fill="#d8c7d9" stroke="${ink}" stroke-width="4" transform="rotate(1.5 195 430)"/>
  <path d="M195 305 v250 M84 432 h222" stroke="${ink}" stroke-width="3" opacity="0.6"/>
  <path d="M430 1040 q 30 -40 70 -10 q 40 28 78 -6" fill="none" stroke="#b9857b" stroke-width="6" stroke-linecap="round"/>
</svg>`;
const ball = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320">
  <circle cx="160" cy="166" r="118" fill="#c9553f" stroke="${ink}" stroke-width="7"/>
  <path d="M86 120 q 70 -46 150 -8" fill="none" stroke="#ee9d86" stroke-width="10" stroke-linecap="round" opacity="0.8"/>
  <circle cx="128" cy="150" r="7" fill="${ink}"/><circle cx="196" cy="150" r="7" fill="${ink}"/>
  <path d="M136 196 q 26 18 52 0" fill="none" stroke="${ink}" stroke-width="5" stroke-linecap="round"/>
</svg>`;
const book = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="320">
  <rect x="52" y="74" width="216" height="180" rx="12" fill="#4f8f86" stroke="${ink}" stroke-width="7"/>
  <path d="M160 76 v176" stroke="${ink}" stroke-width="5"/>
  <path d="M84 118 h52 M84 150 h52 M84 182 h44 M184 118 h52 M184 150 h52 M184 182 h44" stroke="#e9e2cf" stroke-width="7" stroke-linecap="round"/>
  <path d="M96 254 q 64 22 128 0" fill="none" stroke="${ink}" stroke-width="6" stroke-linecap="round"/>
</svg>`;

const write = async (name, svg) => sharp(Buffer.from(svg)).png().toFile(path.join(dir, name));
await Promise.all([write('bg1.png', bg1), write('bg2.png', bg2), write('ball.png', ball), write('book.png', book)]);

const wav = path.join(dir, 'narration.wav');
if (!fs.existsSync(wav)) {
  const result = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=4', '-af', 'volume=0.05', '-ac', '1', wav], {encoding: 'utf8'});
  if (result.status !== 0) throw new Error(result.stderr);
}

const project = {
  version: 1,
  style: 'B2',
  width: 720,
  height: 1280,
  fps: 30,
  voice: {path: 'narration.wav', lead: 0, tail: 0, contains_sfx: true},
  captions: [
    {start: 0.15, end: 1.9, text: 'Un trazo simple.'},
    {start: 2.1, end: 3.85, text: 'Y otro después.'},
  ],
  shots: [
    {
      id: 'shot-1',
      start: 0,
      end: 2,
      layers: [
        {id: 'bg-1', type: 'image', path: 'bg1.png', x: 0, y: 0, w: 1280},
        {id: 'title-1', type: 'text', text: 'PRUEBA B2', x: 120, y: 260, size: 76, bold: true, color: ink},
        {id: 'prop-1', type: 'image', path: 'ball.png', x: 300, y: 760, w: 260,
          motion: {role: 'prop', reason: 'A drawn ball rolls to the right so the test shot has one local action.'},
          keys: [{t: 0.3, x: 300}, {t: 1.7, x: 720}]},
      ],
      portrait: {
        intent: 'Heading on top, one illustrated ball crossing the middle of the phone stage above the caption band.',
        background_ids: ['bg-1'],
        regions: [{
          id: 'stage',
          role: 'prop',
          layer_ids: ['title-1', 'prop-1'],
          region: {x: 110, y: 220, w: 960, h: 1380},
          intent: 'Keep the heading and the complete ball path inside the readable phone stage.',
        }],
      },
    },
    {
      id: 'shot-2',
      start: 2,
      end: 4,
      layers: [
        {id: 'bg-2', type: 'image', path: 'bg2.png', x: 0, y: 0, w: 1280},
        {id: 'title-2', type: 'text', text: 'OTRO GESTO', x: 120, y: 280, size: 70, bold: true, color: ink},
        {id: 'prop-2', type: 'image', path: 'book.png', x: 720, y: 820, w: 260,
          motion: {role: 'prop', reason: 'The drawn book slides left to answer the first beat with a second local action.'},
          keys: [{t: 0.3, x: 720}, {t: 1.7, x: 320}]},
      ],
      portrait: {
        intent: 'A second phone-native beat: heading above an illustrated book that travels left across the stage.',
        background_ids: ['bg-2'],
        regions: [{
          id: 'stage',
          role: 'prop',
          layer_ids: ['title-2', 'prop-2'],
          region: {x: 110, y: 220, w: 960, h: 1380},
          intent: 'Keep the second heading and the entire book path above the caption band.',
        }],
      },
    },
  ],
  sfx: [],
};

fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2) + '\n');
console.log(JSON.stringify({fixture: dir, project: path.join(dir, 'project.json'), files: fs.readdirSync(dir)}, null, 2));
