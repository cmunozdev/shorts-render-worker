#!/usr/bin/env node
/**
 * 24 s benchmark fixture: the same two B2 scenes repeated 12 times with unique
 * ids. Used only to measure frame-parallel scaling; the acceptance fixture is
 * b2-minimo (4 s).
 */
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = path.join(here, 'b2-minimo');
const dir = path.join(here, 'b2-bench-24s');
fs.mkdirSync(dir, {recursive: true});
for (const file of ['bg1.png', 'bg2.png', 'ball.png', 'book.png']) fs.copyFileSync(path.join(source, file), path.join(dir, file));

const narration = path.join(dir, 'narration.wav');
const result = spawnSync(process.env.FFMPEG || 'ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000:duration=24', '-af', 'volume=0.05', '-ac', '1', narration], {encoding: 'utf8'});
if (result.status !== 0) throw new Error(result.stderr);

const base = JSON.parse(fs.readFileSync(path.join(source, 'project.json'), 'utf8'));
const captions = [];
const shots = [];
for (let index = 0; index < 12; index++) {
  const start = index * 2;
  const text = index % 2 === 0 ? 'Un trazo simple.' : 'Y otro después.';
  captions.push({start: start + 0.15, end: start + 1.9, text});
  const even = index % 2 === 0;
  const template = base.shots[even ? 0 : 1];
  const suffix = String(index + 1);
  shots.push({
    ...JSON.parse(JSON.stringify(template)),
    id: `shot-${suffix}`,
    start,
    end: start + 2,
    layers: template.layers.map(layer => {
      const copy = {...layer, id: `${layer.id}-${suffix}`};
      if (layer.id.startsWith('bg')) copy.path = even ? 'bg1.png' : 'bg2.png';
      if (layer.id.startsWith('prop')) copy.path = even ? 'ball.png' : 'book.png';
      if (layer.id.startsWith('title')) copy.text = even ? 'PRUEBA B2' : 'OTRO GESTO';
      return copy;
    }),
    portrait: {
      ...JSON.parse(JSON.stringify(template.portrait)),
      background_ids: [`bg-${even ? 1 : 2}-${suffix}`],
      regions: template.portrait.regions.map(region => ({...region, layer_ids: region.layer_ids.map(id => `${id}-${suffix}`)})),
    },
  });
}

const project = {...base, voice: {...base.voice, path: 'narration.wav'}, captions, shots};
fs.writeFileSync(path.join(dir, 'project.json'), JSON.stringify(project, null, 2) + '\n');
console.log(JSON.stringify({bench: dir, duration: 24, shots: shots.length, captions: captions.length}, null, 2));
