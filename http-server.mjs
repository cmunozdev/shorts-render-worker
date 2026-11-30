/**
 * Minimal HTTP control plane for environments without SSH (Dokploy).
 * No framework, no external queue: an in-process FIFO queue feeds the same
 * renderJob() used by the folder/CLI modes.
 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const ID_RE = /^[a-f0-9-]{36}$/;
const VERSION = '1.0.0';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const now = () => new Date().toISOString();
const mb = value => Math.round(value / 1024 / 1024 * 10) / 10;

function sendJson(res, status, value) {
  const body = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store'});
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = error => { if (!settled) { settled = true; reject(error); } };
    req.on('data', buffer => {
      total += buffer.length;
      if (total > limit) { fail(new HttpError(413, `Upload exceeds ${mb(limit)} MB`)); req.destroy(); return; }
      chunks.push(buffer);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', error => { if (!settled) { settled = true; reject(error); } });
  });
}

function multipartFile(body, boundary) {
  const delimiter = Buffer.from(`--${boundary}`);
  const separator = Buffer.from(`\r\n--${boundary}`);
  let position = body.indexOf(delimiter);
  while (position !== -1) {
    let cursor = position + delimiter.length;
    if (body[cursor] === 45 && body[cursor + 1] === 45) break;
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;
    const headerEnd = body.indexOf('\r\n\r\n', cursor);
    if (headerEnd < 0) break;
    const headers = body.subarray(cursor, headerEnd).toString('utf8');
    const next = body.indexOf(separator, headerEnd + 4);
    if (next < 0) break;
    const disposition = /content-disposition:([^\r\n]+)/i.exec(headers)?.[1] || '';
    const filename = /filename="([^"]*)"/i.exec(disposition)?.[1] ?? /filename=([^;\r\n]+)/i.exec(disposition)?.[1];
    if (filename !== undefined) return {filename, data: body.subarray(headerEnd + 4, next)};
    position = next + 2;
  }
  throw new HttpError(400, 'multipart body contains no file part');
}

function uploadedZip(contentType = '', body) {
  if (/^multipart\/form-data/i.test(contentType)) {
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
    if (!boundary) throw new HttpError(400, 'multipart/form-data without boundary');
    return multipartFile(body, boundary[1] || boundary[2]).data;
  }
  if (/^(application\/zip|application\/x-zip-compressed|application\/octet-stream)/i.test(contentType)) return body;
  if (body.length >= 4 && body[0] === 0x50 && body[1] === 0x4b) return body;
  throw new HttpError(415, 'Send the project as a ZIP: multipart/form-data (file field) or application/zip body');
}

function safeEntryName(name) {
  const normalized = name.replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').some(part => part === '..')) {
    throw new HttpError(400, `Unsafe ZIP entry: ${name}`);
  }
  return normalized;
}

function extractZip(buffer, destination, maxUncompressed) {
  let eocd = -1;
  const floor = Math.max(0, buffer.length - 65557);
  for (let index = buffer.length - 22; index >= floor; index--) {
    if (buffer.readUInt32LE(index) === 0x06054b50) { eocd = index; break; }
  }
  if (eocd < 0) throw new HttpError(400, 'Body is not a ZIP archive (missing end-of-central-directory)');
  const entries = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (entries === 0xffff || directoryOffset === 0xffffffff) throw new HttpError(400, 'ZIP64 archives are not supported');
  if (entries > 20000) throw new HttpError(400, 'ZIP has too many entries');
  if (directoryOffset + directorySize > buffer.length) throw new HttpError(400, 'Corrupt ZIP central directory');

  fs.mkdirSync(destination, {recursive: true});
  let position = directoryOffset;
  let written = 0;
  let totalUncompressed = 0;

  for (let index = 0; index < entries; index++) {
    if (buffer.readUInt32LE(position) !== 0x02014b50) throw new HttpError(400, 'Corrupt ZIP central directory entry');
    const flags = buffer.readUInt16LE(position + 8);
    const method = buffer.readUInt16LE(position + 10);
    const compressed = buffer.readUInt32LE(position + 20);
    const uncompressed = buffer.readUInt32LE(position + 24);
    const nameLength = buffer.readUInt16LE(position + 28);
    const extraLength = buffer.readUInt16LE(position + 30);
    const commentLength = buffer.readUInt16LE(position + 32);
    const localOffset = buffer.readUInt32LE(position + 42);
    const rawName = buffer.subarray(position + 46, position + 46 + nameLength).toString(flags & 0x800 ? 'utf8' : 'latin1');
    position += 46 + nameLength + extraLength + commentLength;
    if (rawName.startsWith('__MACOSX/') || rawName.endsWith('.DS_Store')) continue;

    const name = safeEntryName(rawName);
    if (name.endsWith('/')) { fs.mkdirSync(path.join(destination, name), {recursive: true}); continue; }
    if (compressed === 0xffffffff || uncompressed === 0xffffffff) throw new HttpError(400, 'ZIP64 entries are not supported');
    totalUncompressed += uncompressed;
    if (totalUncompressed > maxUncompressed) throw new HttpError(413, `Uncompressed project exceeds ${mb(maxUncompressed)} MB`);

    if (buffer.readUInt32LE(localOffset) !== 0x04034b50) throw new HttpError(400, `Corrupt ZIP local header: ${rawName}`);
    const localName = buffer.readUInt16LE(localOffset + 26);
    const localExtra = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localName + localExtra;
    const dataEnd = dataStart + compressed;
    if (dataEnd > buffer.length) throw new HttpError(400, `Truncated ZIP entry: ${rawName}`);
    const data = buffer.subarray(dataStart, dataEnd);
    let content;
    if (method === 0) content = data;
    else if (method === 8) {
      try { content = zlib.inflateRawSync(data, {maxOutputLength: Math.max(1, uncompressed)}); }
      catch { throw new HttpError(400, `Cannot inflate ZIP entry: ${rawName}`); }
    } else throw new HttpError(400, `Unsupported ZIP compression method ${method} for ${rawName}`);

    const target = path.resolve(destination, name);
    if (target !== destination && !target.startsWith(destination + path.sep)) throw new HttpError(400, `Unsafe ZIP path: ${rawName}`);
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.writeFileSync(target, content, {mode: 0o644});
    written++;
  }
  return {entries: written, uncompressed_bytes: totalUncompressed};
}

function findProjectFile(root) {
  const direct = path.join(root, 'project.json');
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return direct;
  const found = [];
  (function walk(directory, depth) {
    if (depth > 4) return;
    for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
      if (entry.name === '__MACOSX' || entry.name.startsWith('.')) continue;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(target, depth + 1);
      else if (entry.name === 'project.json') found.push(target);
    }
  })(root, 0);
  if (!found.length) throw new HttpError(400, 'ZIP has no project.json');
  found.sort((a, b) => a.split(path.sep).length - b.split(path.sep).length);
  if (found.length > 1 && found[0].split(path.sep).length === found[1].split(path.sep).length) {
    throw new HttpError(400, 'ZIP contains more than one project.json at the same level');
  }
  return found[0];
}

function tokenMatches(expected, received) {
  if (!expected || typeof received !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export async function startServer({port, host = '0.0.0.0', workDir, jobsLimit = 3, workersPerJob = 1, crf = '20', preset = 'fast', skillRoot, renderJob, collectChecks, token, maxUploadMb = 512, maxUncompressedMb = 4096, log = console.log}) {
  const tokenValue = typeof token === 'string' && token.trim() ? token.trim() : '';
  const uploadLimitMb = Number(maxUploadMb) > 0 ? Number(maxUploadMb) : 512;
  const uncompressedLimitMb = Number(maxUncompressedMb) > 0 ? Number(maxUncompressedMb) : 4096;
  const queue = [];
  const jobs = new Map();
  let running = 0;

  fs.mkdirSync(workDir, {recursive: true});

  const publicStatus = job => ({
    id: job.id,
    status: job.status,
    name: job.name,
    created_at: job.createdAt,
    started_at: job.startedAt || null,
    finished_at: job.finishedAt || null,
    progress: {...job.progress, updated_at: job.updatedAt},
    ...(job.status === 'queued' ? {queue_position: queue.indexOf(job) + 1} : {}),
    ...(job.status === 'failed' ? {error: job.error} : {}),
    ...(job.status === 'complete' ? {
      output_url: `/out/${job.id}.mp4`,
      output_sha256: job.outputSha256,
      output_bytes: job.outputBytes,
      width: job.width, height: job.height, fps: job.fps, duration: job.duration, frames: job.frames,
      workers: job.workers, timings_ms: job.timings,
    } : {}),
  });

  const persist = job => {
    try {
      fs.writeFileSync(path.join(job.dir, 'job.json'), JSON.stringify({...publicStatus(job), internal: {project_file: job.projectFile, output_path: job.outputPath || null}}, null, 2) + '\n');
      job.lastPersist = Date.now();
    } catch (error) { log(`[serve] cannot persist ${job.id}: ${error.message}`); }
  };

  const progress = (job, event) => {
    const phase = event.phase === 'queued' ? 'queued' : event.phase;
    const framesTotal = event.frames_total ?? job.progress.frames_total;
    const framesDone = event.frames_done ?? job.progress.frames_done;
    const percent = framesTotal ? Math.min(100, Math.round(framesDone / framesTotal * 100)) : (phase === 'queued' ? 0 : job.progress.percent || 0);
    job.progress = {phase, frames_done: framesDone, frames_total: framesTotal, percent};
    job.updatedAt = now();
    if (['start', 'concat', 'mux', 'complete', 'failed'].includes(phase) || !job.lastPersist || Date.now() - job.lastPersist > 1000) persist(job);
  };

  const pump = () => {
    while (running < jobsLimit && queue.length) {
      const job = queue.shift();
      running++;
      job.status = 'running';
      job.startedAt = now();
      job.progress = {phase: 'start', frames_done: 0, frames_total: job.progress?.frames_total ?? null, percent: 0};
      job.updatedAt = job.startedAt;
      persist(job);
      log(`[serve] job ${job.id} started (${running}/${jobsLimit} slots)`);
      renderJob({
        projectFile: job.projectFile,
        outDir: path.join(job.dir, 'out'),
        workers: workersPerJob,
        resume: false,
        crf,
        preset,
        skillRoot,
        label: job.name,
        quiet: true,
        onEvent: event => progress(job, event),
      }).then(result => {
        job.status = 'complete';
        job.finishedAt = now();
        job.outputPath = result.output;
        job.outputSha256 = result.output_sha256;
        job.outputBytes = result.size_bytes ?? (fs.existsSync(result.output) ? fs.statSync(result.output).size : null);
        job.width = result.width; job.height = result.height; job.fps = result.fps;
        job.duration = result.duration; job.frames = result.frames; job.workers = result.workers;
        job.timings = result.timings_ms;
        job.progress = {phase: 'complete', frames_done: result.frames, frames_total: result.frames, percent: 100};
        job.updatedAt = now();
        persist(job);
        log(`[serve] job ${job.id} complete: ${result.output}`);
      }).catch(error => {
        job.status = 'failed';
        job.error = error.message;
        job.finishedAt = now();
        job.progress = {...job.progress, phase: 'failed'};
        job.updatedAt = now();
        persist(job);
        log(`[serve] job ${job.id} failed: ${error.message}`);
      }).finally(() => { running--; pump(); });
    }
  };

  const loadPersisted = id => {
    if (!ID_RE.test(id)) return null;
    const directory = path.join(workDir, id);
    const file = path.join(directory, 'job.json');
    if (!fs.existsSync(file)) return null;
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      let outputPath = saved.internal?.output_path || null;
      if (!outputPath && saved.status === 'complete') {
        const outDir = path.join(directory, 'out');
        const candidate = fs.existsSync(outDir) ? fs.readdirSync(outDir).find(name => name.endsWith('.mp4')) : null;
        if (candidate) outputPath = path.join(outDir, candidate);
      }
      const stale = (saved.status === 'running' || saved.status === 'queued') && !jobs.has(id);
      return {
        id: saved.id || id,
        name: saved.name || `film-${id.slice(0, 8)}`,
        status: stale ? 'failed' : saved.status,
        error: stale ? 'worker restarted before this job completed' : saved.error,
        dir: directory,
        projectFile: saved.internal?.project_file,
        createdAt: saved.created_at,
        startedAt: saved.started_at,
        finishedAt: saved.finished_at,
        progress: saved.progress || {phase: 'unknown', frames_done: 0, frames_total: null, percent: 0},
        updatedAt: saved.progress?.updated_at,
        outputPath,
        outputSha256: saved.output_sha256,
        outputBytes: saved.output_bytes,
        width: saved.width, height: saved.height, fps: saved.fps,
        duration: saved.duration, frames: saved.frames, workers: saved.workers,
        timings: saved.timings_ms,
      };
    } catch { return null; }
  };

  const createJob = async (req, res) => {
    const limit = uploadLimitMb * 1024 * 1024;
    const body = await readBody(req, limit);
    if (!body.length) throw new HttpError(400, 'Empty body');
    const zip = uploadedZip(req.headers['content-type'] || '', body);
    if (!zip.length) throw new HttpError(400, 'Empty ZIP body');

    const id = crypto.randomUUID();
    const directory = path.join(workDir, id);
    fs.mkdirSync(directory, {recursive: true});
    let projectFile;
    let extracted;
    try {
      extracted = extractZip(zip, path.join(directory, 'project'), uncompressedLimitMb * 1024 * 1024);
      projectFile = findProjectFile(path.join(directory, 'project'));
    } catch (error) {
      try { fs.rmSync(directory, {recursive: true, force: true}); } catch { /* ignore */ }
      throw error;
    }
    const folder = path.basename(path.dirname(projectFile));
    const name = (folder && folder !== 'project' ? folder : `film-${id.slice(0, 8)}`).replace(/[^A-Za-z0-9._-]+/g, '-');
    const job = {
      id, name, status: 'queued', dir: directory, projectFile,
      createdAt: now(), startedAt: null, finishedAt: null,
      progress: {phase: 'queued', frames_done: 0, frames_total: null, percent: 0},
      updatedAt: now(), zipBytes: zip.length, extractedFiles: extracted.entries,
    };
    jobs.set(id, job);
    persist(job);
    queue.push(job);
    log(`[serve] queued ${id} (${extracted.entries} files, ${mb(zip.length)} MB zip)`);
    pump();
    sendJson(res, 202, {id, status: 'queued', status_url: `/status/${id}`, output_url: `/out/${id}.mp4`});
  };

  const serveOutput = (req, res, id) => {
    if (!ID_RE.test(id)) throw new HttpError(404, 'Unknown job');
    const job = jobs.get(id) || loadPersisted(id);
    if (!job) throw new HttpError(404, 'Unknown job');
    if (job.status !== 'complete') throw new HttpError(409, `Job is ${job.status}`);
    const file = job.outputPath;
    if (!file || !fs.existsSync(file)) throw new HttpError(404, 'Output file not found');
    const stat = fs.statSync(file);
    const range = req.headers.range;
    const headers = {'content-type': 'video/mp4', 'accept-ranges': 'bytes', 'cache-control': 'no-store', 'content-disposition': `inline; filename="${id}.mp4"`};
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (!match) throw new HttpError(416, 'Invalid Range');
      let start = match[1] ? Number(match[1]) : 0;
      let end = match[2] ? Number(match[2]) : stat.size - 1;
      if (!match[1] && match[2]) { start = Math.max(0, stat.size - Number(match[2])); end = stat.size - 1; }
      if (start > end || start >= stat.size) { res.writeHead(416, {'content-range': `bytes */${stat.size}`}); res.end(); return; }
      end = Math.min(end, stat.size - 1);
      res.writeHead(206, {...headers, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${stat.size}`});
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(file, {start, end}).pipe(res);
      return;
    }
    res.writeHead(200, {...headers, 'content-length': stat.size});
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  };

  const health = async res => {
    let checks;
    try { checks = await collectChecks(skillRoot); }
    catch (error) { checks = {ok: false, checks: {}, details: {error: error.message}}; }
    const body = {
      ok: checks.ok,
      service: 'stickman-render-worker',
      version: VERSION,
      uptime_s: Math.round(process.uptime()),
      checks: checks.checks,
      details: checks.details,
      load: {
        cpus: os.cpus().length,
        load_average: os.loadavg().map(value => Math.round(value * 100) / 100),
        free_memory_mb: mb(os.freemem()),
        total_memory_mb: mb(os.totalmem()),
        process_rss_mb: mb(process.memoryUsage().rss),
      },
      queue: {jobs_limit: jobsLimit, running, queued: queue.length, active_job_ids: [...jobs.values()].filter(job => job.status === 'running').map(job => job.id)},
      auth: {required: true, token_configured: Boolean(tokenValue)},
    };
    sendJson(res, checks.ok ? 200 : 503, body);
  };

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url || '/', 'http://localhost');
    const pathname = url.pathname;
    try {
      if (pathname === '/health' && (req.method === 'GET' || req.method === 'HEAD')) { await health(res); return; }
      if (!tokenValue) throw new HttpError(503, 'RENDER_TOKEN is not configured; only /health is available');
      if (!tokenMatches(tokenValue, req.headers['x-render-token'])) throw new HttpError(401, 'Missing or invalid x-render-token');
      if (pathname === '/render' && req.method === 'POST') { await createJob(req, res); return; }
      if (pathname === '/jobs' && req.method === 'GET') {
        sendJson(res, 200, {jobs: [...jobs.values()].map(publicStatus), running, queued: queue.length});
        return;
      }
      const statusMatch = /^\/status\/([a-f0-9-]{36})$/.exec(pathname);
      if (statusMatch && req.method === 'GET') {
        const job = jobs.get(statusMatch[1]) || loadPersisted(statusMatch[1]);
        if (!job) throw new HttpError(404, 'Unknown job');
        sendJson(res, 200, publicStatus(job));
        return;
      }
      const outMatch = /^\/out\/([a-f0-9-]{36})\.mp4$/.exec(pathname);
      if (outMatch && (req.method === 'GET' || req.method === 'HEAD')) { serveOutput(req, res, outMatch[1]); return; }
      throw new HttpError(404, 'Not found');
    } catch (error) {
      const status = error.status || 500;
      if (!res.headersSent) sendJson(res, status, {error: error.message});
      else res.destroy();
      if (!(error instanceof HttpError)) log(`[serve] ${req.method} ${pathname}: ${error.stack || error.message}`);
    } finally {
      log(`[serve] ${req.method} ${pathname} ${res.statusCode} ${Date.now() - started}ms`);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  log(`[serve] listening on http://${host}:${port} jobs=${jobsLimit} workers/job=${workersPerJob} token=${tokenValue ? 'configured' : 'MISSING (health only)'}`);

  const shutdown = signal => {
    log(`[serve] ${signal}: closing`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  return server;
}
