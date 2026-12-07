#!/usr/bin/env node
/**
 * Ground Control: a local, zero-dependency dashboard over a folder of projects.
 *
 *   node server.js [--root <dir>] [--port <n>] [--open]
 *
 * Node stdlib only. See CONTRACT.md §2 for the API this implements.
 */

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import * as util from './lib/util.js';
import * as scan from './lib/scan.js';
import * as docslib from './lib/docs.js';
// Forge (CONTRACT-FORGE.md): appended feature, routes live at the bottom.
import * as brieflib from './lib/brief.js';
import * as jobslib from './lib/jobs.js';
import * as generate from './lib/generate.js';
import * as modelslib from './lib/models.js';
// The local-model tier (CONTRACT-LOCAL.md): ollama status and model list.
import * as locallib from './lib/local.js';
// The source registry (CONTRACT-SOURCES.md): every folder Ground Control watches.
import * as sourceslib from './lib/sources.js';
// Completed marks (CONTRACT-COMPLETE.md): the one fact the user tells Ground Control.
import * as markslib from './lib/marks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const { PathError, resolveInside, mimeFor, STATIC_EXT } = util;

/* ------------------------------------------------------------------ *
 * Never die
 * ------------------------------------------------------------------ */

process.on('uncaughtException', (err) => {
  console.error('[ground-control] uncaught exception:', (err && err.stack) || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[ground-control] unhandled rejection:', (reason && reason.stack) || reason);
});

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

const DEFAULT_ROOT = path.join(os.homedir(), 'coding_projects');
const DEFAULT_PORT = 7377;

function parseArgs(argv) {
  const opts = { root: null, port: DEFAULT_PORT, open: false, config: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) { opts.root = argv[++i]; }
    else if (a.startsWith('--root=')) { opts.root = a.slice(7); }
    else if (a === '--config' && argv[i + 1]) { opts.config = argv[++i]; }
    else if (a.startsWith('--config=')) { opts.config = a.slice(9); }
    else if (a === '--port' && argv[i + 1]) { opts.port = Number(argv[++i]) || DEFAULT_PORT; }
    else if (a.startsWith('--port=')) { opts.port = Number(a.slice(7)) || DEFAULT_PORT; }
    else if (a === '--open') { opts.open = true; }
  }
  if (opts.root) opts.root = path.resolve(opts.root);
  if (!opts.config && process.env.GROUND_CONTROL_CONFIG) opts.config = process.env.GROUND_CONTROL_CONFIG;
  if (opts.config) opts.config = path.resolve(opts.config);
  return opts;
}

const ARGS = parseArgs(process.argv.slice(2));
const PUBLIC_DIR = path.join(__dirname, 'public');

/* ------------------------------------------------------------------ *
 * Sources: every folder the dashboard watches (CONTRACT-SOURCES.md)
 *
 * Ground Control started as a window onto one directory. It is now a window onto a
 * list of them: folders-of-projects, single projects scattered around the
 * disk, or both. `--root` still works and still names the folder shown first;
 * it just seeds the list instead of being the whole of it.
 * ------------------------------------------------------------------ */

const SOURCES = new sourceslib.Registry({
  file: ARGS.config || undefined,
  seedRoot: ARGS.root || DEFAULT_ROOT,
  ensure: ARGS.root || undefined,
});

if (SOURCES.loadError) console.error('[sources]', SOURCES.loadError);

/* ------------------------------------------------------------------ *
 * Completed marks (CONTRACT-COMPLETE.md)
 *
 * Every other field on a project is observed. This one is declared: a
 * finished project and an abandoned one look identical from the outside, so
 * the user says which is which and Ground Control remembers. The marks sit
 * beside the source registry, so `--config` isolates them for the tests too.
 * ------------------------------------------------------------------ */

const MARKS = new markslib.Marks({ sourcesFile: SOURCES.file });

if (MARKS.loadError) console.error('[marks]', MARKS.loadError);

/**
 * A mark changed. The scan cache holds `completed` on every project, so it has
 * to be corrected rather than left to expire; patching it in place beats
 * dropping it, because a full re-walk to flip one boolean is pure waste.
 */
function marksChanged() {
  if (cache && cache.payload) MARKS.applyTo(cache.payload.projects);
  for (const cb of [...sourceWatchers]) {
    try { cb(); } catch { /* a dead client must not break the next one */ }
  }
}

/**
 * The folder the header calls "the root". Kept as a live getter rather than a
 * constant because the user can now remove it while the server is running.
 */
function primaryRoot() {
  const p = SOURCES.primary();
  return p ? p.path : null;
}

/**
 * The path-safety anchor for one project: the source it came from. Every guard
 * that used to compare against a single global ROOT compares against this, so
 * a project in an added folder is exactly as protected as one in the original
 * root, and a project belonging to no source at all is refused outright.
 */
function anchorFor(project) {
  if (!project || !project.path) return null;
  if (project.sourceKind === 'project') return path.dirname(path.resolve(project.path));
  if (project.sourcePath) return path.resolve(project.sourcePath);
  const owner = SOURCES.ownerOf(project.path);
  if (!owner) return null;
  return owner.kind === 'project' ? path.dirname(owner.path) : owner.path;
}

/** Watchers that want to know the source list changed (the SSE clients). */
const sourceWatchers = new Set();

function subscribeSources(cb) {
  sourceWatchers.add(cb);
  return () => sourceWatchers.delete(cb);
}

/** Called after any mutation of the registry. Never throws at the caller. */
function sourcesChanged() {
  cache = null;
  scanGeneration++;
  for (const cb of [...sourceWatchers]) {
    try { cb(); } catch { /* a dead client must not break the next one */ }
  }
}

/* ------------------------------------------------------------------ *
 * Scan cache
 * ------------------------------------------------------------------ */

/**
 * Scan freshness window. Must sit comfortably above AGENT_POLL_MS (5000): the
 * SSE agent poller calls getScan(false) on every tick but only needs the
 * project list, not a fresh filesystem walk. A full scan takes ~800ms, so a
 * TTL near the poll interval lands the freshness check on alternating sides of
 * the boundary and triggers a synchronous 32k-dirent re-walk every ~10s even
 * when nothing on disk changed. Explicit-refresh paths pass fresh=true and
 * bypass the cache, so staleness here is not user-visible.
 */
const CACHE_TTL_MS = 30000;
let cache = null;          // { payload, at }
let inFlight = null;       // dedupe concurrent rescans
/**
 * Bumped whenever the source list changes. A scan that started against the old
 * list must not be handed out as, or cached as, the answer for the new one,
 * otherwise adding a folder can report zero projects because a scan already in
 * flight (which had never heard of it) finished first.
 */
let scanGeneration = 0;
let inFlightGeneration = -1;

async function getScan(fresh) {
  if (!fresh && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.payload;
  if (inFlight && inFlightGeneration === scanGeneration) return inFlight;
  const generation = scanGeneration;
  inFlightGeneration = generation;
  inFlight = (async () => {
    try {
      const payload = await scan.scanSources(SOURCES.all());
      payload.sources = SOURCES.describeAll();
      // CONTRACT-COMPLETE.md: folded in here, at the one point every consumer
      // passes through, so the grid, the detail view and the Reclaim sweep all
      // see `completed` without any of them knowing where marks are stored.
      MARKS.applyTo(payload.projects);
      // CONTRACT-COMMS.md §3c: detaching a folder is how you revoke a chat
      // agent's access to it, so its chats go with it. A chat mid-turn is left
      // alone; `send` refuses on the next message anyway.
      try { commslib.pruneMissing(new Set(payload.projects.map((x) => x.id))); }
      catch { /* pruning must never fail a scan */ }
      if (generation === scanGeneration) cache = { payload, at: Date.now() };
      return payload;
    } catch (err) {
      console.error('[ground-control] scan failed:', (err && err.stack) || err);
      // Serve the last good payload rather than blanking the dashboard.
      if (cache) return cache.payload;
      return {
        root: primaryRoot(),
        sources: SOURCES.describeAll(),
        scannedAt: new Date().toISOString(),
        durationMs: 0,
        projects: [],
      };
    } finally {
      if (inFlightGeneration === generation) { inFlight = null; inFlightGeneration = -1; }
    }
  })();
  return inFlight;
}

/** Find a ProjectSummary by id, refreshing the scan if the id is unknown. */
async function findProject(id) {
  let payload = await getScan(false);
  let p = payload.projects.find((x) => x.id === id);
  if (!p) {
    payload = await getScan(true);       // maybe it appeared since the last scan
    p = payload.projects.find((x) => x.id === id);
  }
  return p || null;
}

/* ------------------------------------------------------------------ *
 * Responses
 * ------------------------------------------------------------------ */

function sendJSON(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJSON(res, status, { error: message });
}

/** decodeURIComponent that returns null instead of throwing on malformed input. */
function safeDecode(str) {
  try { return decodeURIComponent(str); } catch { return null; }
}

/* ------------------------------------------------------------------ *
 * Static files (public/)
 * ------------------------------------------------------------------ */

async function serveStatic(res, urlPath) {
  let rel = safeDecode(urlPath);
  if (rel === null) return sendError(res, 400, 'bad request');
  if (rel === '/' || rel === '') rel = '/index.html';
  rel = rel.replace(/^\/+/, '');

  let abs;
  try {
    abs = resolveInside(PUBLIC_DIR, rel);
  } catch {
    return sendError(res, 403, 'forbidden');
  }

  const ext = path.extname(abs).toLowerCase();
  if (!STATIC_EXT.has(ext)) return sendError(res, 404, 'not found');

  let st;
  try {
    st = await fsp.stat(abs);
  } catch {
    // public/index.html may simply not exist yet during parallel development.
    return sendError(res, 404, 'not found');
  }
  if (!st.isFile()) return sendError(res, 404, 'not found');

  res.writeHead(200, {
    'Content-Type': mimeFor(abs),
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  const stream = fs.createReadStream(abs);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

/* ------------------------------------------------------------------ *
 * /api/doc and /api/raw
 * ------------------------------------------------------------------ */

const DOC_MAX_BYTES = 2 * 1024 * 1024;

async function handleDoc(res, query) {
  const id = query.get('id');
  const rel = query.get('path');
  if (!id || !rel) return sendError(res, 400, 'id and path are required');

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  let abs;
  try {
    abs = resolveInside(project.path, rel);
  } catch (err) {
    return sendError(res, err instanceof PathError ? 403 : 400, 'forbidden path');
  }

  let st;
  try { st = await fsp.stat(abs); } catch { return sendError(res, 404, 'not found'); }
  if (!st.isFile()) return sendError(res, 404, 'not found');

  const relPosix = path.relative(project.path, abs).split(path.sep).join('/');
  const mediaType = mimeFor(abs);

  /* A binary file is described, not decoded. Reading a PNG as UTF-8 gives a
   * screenful of replacement characters, not a preview, so the reader is told
   * what the file is and points an <img>, <video> or frame at /api/raw for the
   * bytes. The size cap below deliberately does not apply here: nothing is
   * read, so a 40 MB screenshot previews fine. It is 40 MB of *text* that
   * would not. Extension first (cheap, and right for a file too short to
   * sniff), then a NUL byte in the first 4 KB, which is what actually makes
   * bytes undisplayable as text. */
  if (util.isBinaryExt(path.extname(abs)) || await hasNulByte(abs)) {
    return sendJSON(res, 200, {
      project: project.name,
      path: relPosix,
      title: path.basename(relPosix),
      kind: 'binary',
      contentType: 'binary',
      mediaType,
      binary: true,
      content: '',
      sizeBytes: st.size,
      mtimeISO: new Date(st.mtimeMs).toISOString(),
    });
  }

  if (st.size > DOC_MAX_BYTES) return sendError(res, 413, 'file too large');

  let content;
  try { content = await fsp.readFile(abs, 'utf8'); }
  catch { return sendError(res, 500, 'unreadable file'); }

  const known = project.docs.find((d) => d.path === relPosix);
  const kind = known ? known.kind : (docslib.classify(relPosix) || 'doc');
  const contentType = known ? known.contentType : docslib.contentTypeFor(relPosix);

  let title = known ? known.title : null;
  if (!title) {
    if (contentType === 'markdown') title = docslib.markdownTitle(content);
    else if (contentType === 'html') title = docslib.htmlTitle(content);
    if (!title) title = path.basename(relPosix);
  }

  sendJSON(res, 200, {
    project: project.name,
    path: relPosix,
    title,
    kind,
    contentType,
    mediaType,
    binary: false,
    content,
    sizeBytes: st.size,
    mtimeISO: new Date(st.mtimeMs).toISOString(),
  });
}

/** True if the first 4 KB hold a NUL byte: the cheap, reliable "not text" tell. */
async function hasNulByte(abs) {
  let fh = null;
  try {
    fh = await fsp.open(abs, 'r');
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, 4096, 0);
    return buf.subarray(0, bytesRead).includes(0);
  } catch {
    return false;
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function handleRaw(req, res, query) {
  const id = query.get('id');
  const rel = query.get('path');
  if (!id || !rel) return sendError(res, 400, 'id and path are required');

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  let abs;
  try {
    abs = resolveInside(project.path, rel);
  } catch (err) {
    return sendError(res, err instanceof PathError ? 403 : 400, 'forbidden path');
  }

  let st;
  try { st = await fsp.stat(abs); } catch { return sendError(res, 404, 'not found'); }
  if (!st.isFile()) return sendError(res, 404, 'not found');

  res.writeHead(200, {
    'Content-Type': mimeFor(abs),
    'Content-Length': st.size,
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(abs);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

/* ------------------------------------------------------------------ *
 * /api/stream: Server-Sent Events
 * ------------------------------------------------------------------ */

const DEBOUNCE_MS = 800;
const PING_MS = 25000;

function handleStream(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  const watchers = [];
  let debounceTimer = null;
  let pingTimer = null;
  let unwatchAgents = null;                                 // Workbench §4
  let unwatchForge = null;                                  // Forge build indicator
  let unwatchSources = null;                                // Sources §4

  const send = (event, data) => {
    if (closed) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (unwatchAgents) { try { unwatchAgents(); } catch { /* ignore */ } unwatchAgents = null; }
    if (unwatchForge) { try { unwatchForge(); } catch { /* ignore */ } unwatchForge = null; }
    if (unwatchSources) { try { unwatchSources(); } catch { /* ignore */ } unwatchSources = null; }
    for (const w of watchers) {
      try { w.close(); } catch { /* already dead */ }
    }
    watchers.length = 0;
    try { res.end(); } catch { /* ignore */ }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
  res.on('close', cleanup);

  send('hello', { ok: true });

  pingTimer = setInterval(() => { send('ping', {}); }, PING_MS);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();

  const rescan = () => {
    debounceTimer = null;
    if (closed) return;
    getScan(true)
      .then((payload) => withAgents(payload))               // Workbench §4
      .then((payload) => { send('projects', payload); })
      .catch((err) => { console.error('[ground-control] stream rescan failed:', err && err.message); });
  };

  const onChange = () => {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(rescan, DEBOUNCE_MS);
  };

  /**
   * fs.watch throws on missing paths, hits EMFILE, and emits 'error' when a
   * watched directory is deleted. Every watcher is therefore wrapped and
   * failures are silently skipped: a dashboard is not worth a crash.
   */
  const watch = (target) => {
    if (watchers.length >= 400) return;      // fd budget guard
    try {
      if (!fs.existsSync(target)) return;
      const w = fs.watch(target, { persistent: false }, onChange);
      w.on('error', () => { try { w.close(); } catch { /* ignore */ } });
      watchers.push(w);
    } catch { /* ENOENT / EMFILE / EPERM: skip this path */ }
  };

  // A project gaining or losing a live agent re-emits `projects` on the same
  // 800 ms debounce as a filesystem change. (Workbench §4)
  unwatchAgents = workbenchWatchAgents(onChange);

  // A Forge job starting or finishing re-emits `projects` on the same debounce,
  // so the dashboard's build indicator appears and clears without polling.
  unwatchForge = jobslib.subscribeAll(() => onChange());

  // Adding or removing a folder re-emits `projects` at once: the grid must
  // not wait 30 s for the cache to lapse before the new cards appear.
  unwatchSources = subscribeSources(() => { rescan(); rewatch(); });

  /* Every source, every project directory inside it, and each repo's
   * HEAD + refs. Re-run from scratch whenever the source list changes, so a
   * newly added folder is watched without reconnecting the stream. */
  function rewatch() {
    if (closed) return;
    for (const w of watchers) { try { w.close(); } catch { /* already dead */ } }
    watchers.length = 0;
    for (const source of SOURCES.all()) {
      if (source.kind === 'project') {
        watchProject(source.path);
        continue;
      }
      watch(source.path);
      let names = [];
      try { names = scan.listProjectDirs(source.path); } catch { names = []; }
      for (const name of names) watchProject(path.join(source.path, name));
    }
  }

  function watchProject(dir) {
    watch(dir);
    watch(path.join(dir, '.git', 'HEAD'));
    watch(path.join(dir, '.git', 'refs'));
    watch(path.join(dir, '.git', 'refs', 'heads'));
  }

  rewatch();
}

/* ------------------------------------------------------------------ *
 * Router
 * ------------------------------------------------------------------ */

async function route(req, res) {
  let parsed;
  try {
    parsed = new URL(req.url, 'http://localhost');
  } catch {
    return sendError(res, 400, 'bad request');
  }
  const pathname = parsed.pathname;
  const query = parsed.searchParams;

  // Forge (CONTRACT-FORGE.md §6). Dispatched before the read-only method guard
  // because generate/cancel/save are POSTs; the handler checks methods itself.
  if (pathname.startsWith('/api/forge/')) return handleForge(req, res, pathname);

  // Workbench (CONTRACT-WORKBENCH.md §4). Also dispatched before the read-only
  // method guard because /api/open is a POST; the handler checks methods itself.
  if (pathname === '/api/editors' || pathname === '/api/open' || pathname === '/api/agents'
      || pathname.startsWith('/api/agents/')) {
    return handleWorkbench(req, res, pathname, query);
  }

  // Comms (CONTRACT-COMMS.md §4). Sending, stopping and closing are POSTs;
  // the handler checks methods itself, and checks that the caller is on this
  // machine before any of them.
  if (pathname.startsWith('/api/comms/')) return handleComms(req, res, pathname);

  // Run (README "Run: one button"). Starting and stopping are POSTs, every
  // route is loopback-only: a run executes the project's own commands.
  if (pathname.startsWith('/api/run/')) return handleRun(req, res, pathname);

  // Shell: the command box on each project. The one route that runs a
  // command the person typed, so it is the most guarded (see handleShell).
  if (pathname.startsWith('/api/shell/')) return handleShell(req, res, pathname);

  // Reclaim (CONTRACT-RECLAIM.md §5). Dispatched before the read-only method
  // guard because the trash route is a POST; the handler checks methods itself.
  if (pathname === '/api/reclaim' || pathname.startsWith('/api/reclaim/')) {
    return handleReclaim(req, res, pathname, query);
  }

  // Sources (CONTRACT-SOURCES.md §3). Adding and removing folders are POSTs
  // and DELETEs; the handler checks methods itself.
  if (pathname === '/api/sources' || pathname.startsWith('/api/sources/')
      || pathname === '/api/browse' || pathname === '/api/pick-folder') {
    return handleSources(req, res, pathname, query);
  }

  // Completed marks (CONTRACT-COMPLETE.md §3). Marking is a POST and unmarking
  // a DELETE; the handler checks methods itself.
  if (pathname === '/api/complete' || pathname.startsWith('/api/complete/')) {
    return handleComplete(req, res, pathname, 'completed');
  }
  // Its sibling, the ongoing mark (CONTRACT-COMPLETE.md §7), is the same
  // handler with the other kind.
  if (pathname === '/api/ongoing' || pathname.startsWith('/api/ongoing/')) {
    return handleComplete(req, res, pathname, 'ongoing');
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendError(res, 405, 'method not allowed');
  }

  if (pathname === '/api/projects') {
    const payload = await getScan(query.get('fresh') === '1');
    return sendJSON(res, 200, await withAgents(payload));   // Workbench §4

  }

  if (pathname.startsWith('/api/project/')) {
    const id = safeDecode(pathname.slice('/api/project/'.length));
    if (!id) return sendError(res, id === null ? 400 : 404, id === null ? 'bad request' : 'unknown project');
    const summary = await findProject(id);
    if (!summary) return sendError(res, 404, 'unknown project');
    const detail = await scan.projectDetail(summary);
    return sendJSON(res, 200, await withAgent(detail));     // Workbench §4
  }

  if (pathname === '/api/doc') return handleDoc(res, query);
  if (pathname === '/api/raw') return handleRaw(req, res, query);
  if (pathname === '/api/stream') return handleStream(req, res);

  if (pathname.startsWith('/api/')) return sendError(res, 404, 'unknown endpoint');

  return serveStatic(res, pathname);
}

const server = http.createServer((req, res) => {
  Promise.resolve()
    .then(() => route(req, res))
    .catch((err) => {
      console.error('[ground-control] request error:', (err && err.stack) || err);
      if (!res.headersSent) sendError(res, 500, 'internal error');
      else { try { res.end(); } catch { /* ignore */ } }
    });
});

server.on('clientError', (err, socket) => {
  try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ }
});

server.listen(ARGS.port, () => {
  const watched = SOURCES.all();
  const where = watched.length === 0 ? 'no folders yet'
    : watched.length === 1 ? watched[0].path
      : `${primaryRoot() || watched[0].path} and ${watched.length - 1} more folder${watched.length === 2 ? '' : 's'}`;
  console.log(`Ground Control watching ${where} → http://localhost:${ARGS.port}`);
  // Warm the cache so the first page load is instant.
  getScan(true).catch(() => {});
  // Rebuild the Forge registry from disk. Without this a generated-but-unsaved
  // artifact becomes unreachable the moment Ground Control restarts: the staged HTML
  // survives, but nothing maps a project back to it. FORGE_DIR is declared
  // further down the module; this callback runs after evaluation, so it is set.
  try {
    jobslib.setPersistDir(FORGE_DIR);
    const rec = jobslib.hydrate(FORGE_DIR);
    if (rec.restored || rec.dropped) {
      console.log(`[forge] restored ${rec.restored} job(s)`
        + (rec.interrupted ? `, ${rec.interrupted} interrupted by the restart` : '')
        + (rec.dropped ? `, ${rec.dropped} dropped (staged file gone)` : ''));
    }
  } catch (err) {
    console.error('[forge] job restore failed:', (err && err.message) || err);
  }
  if (ARGS.open) {
    try {
      execFile('open', [`http://localhost:${ARGS.port}`], () => {});
    } catch { /* not macOS, or `open` unavailable */ }
  }
});

server.on('error', (err) => {
  console.error(`[ground-control] server error: ${err && err.message}`);
  if (err && err.code === 'EADDRINUSE') process.exit(1);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { server.close(); } catch { /* ignore */ }
    process.exit(0);
  });
}

export { server, getScan, SOURCES, primaryRoot };

/* ================================================================== *
 * GROUND_CONTROL FORGE: artifact generation (CONTRACT-FORGE.md §6)
 *
 * Appended below the original server. Nothing above this line was
 * restructured; `route()` gained one dispatch line for `/api/forge/`.
 *
 * Safety posture (contract §2): generation only ever writes into
 * `<ground-control>/.forge/<projectId>/<jobId>.html`. Writing into a real project is a
 * separate, explicit POST that re-runs the same three path gates as /api/doc,
 * accepts `.html` only, and refuses to overwrite without `overwrite: true`.
 * ================================================================== */

const FORGE_DIR = path.join(__dirname, '.forge');
const FORGE_BODY_LIMIT = 64 * 1024;
const FORGE_PING_MS = 25000;

// Agent F owns the canonical DEFAULT_MODEL. Pick it up if the module is there,
// otherwise fall back so Forge still works during parallel development.
let FORGE_DEFAULT_MODEL = generate.FALLBACK_MODEL;
// One list, lib/models.js, shared with Comms and shipped to the browser.
const FORGE_MODELS = modelslib.MODELS;
import('./lib/house-style.js')
  .then((m) => { if (m && typeof m.DEFAULT_MODEL === 'string') FORGE_DEFAULT_MODEL = m.DEFAULT_MODEL; })
  .catch(() => { /* not built yet: the fallback stands */ });

// Stop any in-flight generation when the server goes down, so no orphaned
// `claude` process outlives it. `exit` is used as well as the signals because
// the existing signal handler above calls process.exit() straight away, and
// child.kill() is synchronous so it still lands.
for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
  process.on(sig, () => { try { jobslib.cancelAll(); } catch { /* ignore */ } });
  // Comms children are detached into their own process groups, so they would
  // outlive the server unless they are signalled here (CONTRACT-COMMS.md §3).
  process.on(sig, () => {
    try { commslib.stopAll(); } catch { /* ignore */ }
    try { commslib.persistNow(); } catch { /* ignore */ }
  });
}

/** Read and parse a JSON request body. Resolves to `{}` for an empty body. */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > FORGE_BODY_LIMIT) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        try { req.destroy(); } catch { /* ignore */ }
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => reject(Object.assign(new Error('bad request'), { status: 400 })));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
  });
}

/** Staging path for a job: `<ground-control>/.forge/<projectId>/<jobId>.html`. */
function stagingPathFor(projectId, jobId) {
  const safeProject = String(projectId).replace(/[^a-z0-9._-]/gi, '-').slice(0, 80) || 'project';
  const safeJob = String(jobId).replace(/[^a-z0-9._-]/gi, '-').slice(0, 40) || 'job';
  return path.join(FORGE_DIR, safeProject, `${safeJob}.html`);
}

async function handleForge(req, res, pathname) {
  const rest = pathname.slice('/api/forge/'.length);

  if (rest === 'status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return forgeStatus(res);
  }

  if (rest === 'generate') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return forgeGenerate(req, res);
  }

  if (rest.startsWith('job/')) {
    const parts = rest.slice('job/'.length).split('/');
    const jobId = safeDecode(parts[0] || '');
    if (!jobId) return sendError(res, 400, 'bad request');
    const action = parts[1] || '';

    const job = jobslib.get(jobId);
    if (!job) return sendError(res, 404, 'unknown job');

    if (!action) {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
      return sendJSON(res, 200, forgeJobJSON(job));
    }
    if (action === 'stream') {
      if (req.method !== 'GET') return sendError(res, 405, 'method not allowed');
      return forgeStream(req, res, job);
    }
    if (action === 'preview') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
      return forgePreview(req, res, job);
    }
    if (action === 'cancel') {
      if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
      const updated = jobslib.cancel(jobId);
      return sendJSON(res, 200, forgeJobJSON(updated));
    }
    if (action === 'save') {
      if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
      return forgeSave(req, res, job);
    }
    return sendError(res, 404, 'unknown endpoint');
  }

  return sendError(res, 404, 'unknown endpoint');
}

/* ---- GET /api/forge/status ---------------------------------------- */

async function forgeStatus(res) {
  let claude = { available: false, version: null, path: null };
  try { claude = generate.claudeAvailable(); } catch { /* reported as unavailable */ }

  // CONTRACT-LOCAL.md §5: `local` appears in `tiers` only when ollama is
  // actually reachable, and never throws if it is not.
  let ollama = { available: false, version: null, models: [], defaultModel: null, error: 'the local-model tier is unavailable' };
  try { ollama = await locallib.ollamaStatus(); } catch (err) {
    ollama = { available: false, version: null, models: [], defaultModel: null, error: String((err && err.message) || err) };
  }

  const tiers = ['template', 'authored'];
  if (ollama.available) tiers.push('local');

  sendJSON(res, 200, {
    claude: { available: Boolean(claude.available), version: claude.version || null },
    ollama: {
      available: Boolean(ollama.available),
      version: ollama.version || null,
      host: ollama.host || null,
      models: Array.isArray(ollama.models) ? ollama.models : [],
      defaultModel: ollama.defaultModel || null,
      error: ollama.error || null,
    },
    tiers,
    defaultModel: FORGE_DEFAULT_MODEL,
    models: FORGE_MODELS,
    runningJobs: jobslib.running().map(forgeJobJSON),
    // Plain wording, per contract §0b.4: nothing here is billed per run.
    billingNote: 'Generation runs through your authenticated Claude CLI and counts toward your Claude subscription. Cost figures are list-price equivalents, not money charged.',
    // CONTRACT-LOCAL.md §5: never a money figure for the local tier.
    localNote: 'The local tier runs a model on this machine through ollama. It works offline and costs nothing: no API key, no subscription usage.',
  });
}

/**
 * The Job as the API reports it, plus the local tier's verification summary
 * (CONTRACT-LOCAL.md §3) when there is one. `lib/jobs.js` is not ours to
 * change, so the extra field is added here.
 */
function forgeJobJSON(job) {
  const out = jobslib.toJSON(job);
  if (out && job && job.verification) out.verification = job.verification;
  // The structural report (CONTRACT-FORGE.md §4.6). Shown to the reader
  // because a document's shape is a fact about it they can act on.
  if (out && job && job.shape) out.shape = job.shape;
  // Which parts of the project the document addressed, and which it did not
  // (CONTRACT-FORGE.md §4.7). Shown beside the shape for the same reason.
  if (out && job && job.coverage) out.coverage = job.coverage;
  // Whether each part is taught, not only covered (§4.8), and every model
  // turn the job ran, so the usage figure can say what it paid for.
  if (out && job && job.teaching) out.teaching = job.teaching;
  if (out && job && Array.isArray(job.turns)) out.turns = job.turns;
  // What could not be fixed automatically, and whether the page had to be
  // built from facts: said beside the result rather than as a failure.
  if (out && job && Array.isArray(job.issues)) out.issues = job.issues;
  if (out && job && job.fallback) out.fallback = job.fallback;
  return out;
}

/* ---- POST /api/forge/generate ------------------------------------- */

async function forgeGenerate(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const id = typeof body.id === 'string' ? body.id : '';
  if (!id) return sendError(res, 400, 'id is required');

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  const existing = jobslib.runningForProject(project.id);
  if (existing) {
    return sendJSON(res, 409, {
      error: 'a generation is already running for this project',
      jobId: existing.id,
      job: forgeJobJSON(existing),
    });
  }

  // What document to make. Orthogonal to `tier`, with one hard interaction
  // enforced below: only the authored tier can write a rationale.
  if (body.kind !== undefined && !jobslib.KINDS.has(body.kind)) {
    return sendError(res, 400, `kind must be one of: ${[...jobslib.KINDS.keys()].join(', ')}`);
  }
  const kind = jobslib.normalizeKind(body.kind);

  const tier = (body.tier === 'template' || body.tier === 'local') ? body.tier : 'authored';

  // Only onboarding has a deterministic floor. The rationale and code-breakdown
  // documents must be checkable against the real source, and only the authored
  // tier can read it (CONTRACT-FORGE.md §0).
  if (kind !== 'onboarding' && tier !== 'authored') {
    const what = jobslib.labelForKind(kind);
    return sendJSON(res, 400, {
      error: `The ${what} requires the authored tier. It has to be checked against the actual code: the data-only tier involves no model at all, and the local tier writes from the brief alone with no access to the repository.`,
      kind,
      tier,
      requiredTier: 'authored',
    });
  }
  const requestedModel = typeof body.model === 'string' && body.model.trim()
    ? body.model.trim().slice(0, 80)
    : '';
  // The local tier's models are ollama tags, not Claude models, so the Claude
  // default must never be substituted in for it (CONTRACT-LOCAL.md §5).
  const model = tier === 'local' ? requestedModel : (requestedModel || FORGE_DEFAULT_MODEL);
  // Free text, treated strictly as data when it reaches the prompt.
  const audience = typeof body.audience === 'string'
    ? body.audience.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200)
    : null;

  if (tier === 'authored') {
    const claude = generate.claudeAvailable();
    if (!claude.available) {
      return sendJSON(res, 503, {
        error: 'the claude CLI is not available, so the authored tier cannot run',
        tier: 'authored',
        fallbackTier: 'template',
      });
    }
  }

  // CONTRACT-LOCAL.md §5: reject with a clear message when ollama is
  // unreachable, and never hang. `ollamaStatus()` has its own short timeout and
  // resolves to `available:false` rather than throwing.
  let localModel = model;
  if (tier === 'local') {
    let ollama;
    try { ollama = await locallib.ollamaStatus(); }
    catch (err) { ollama = { available: false, models: [], error: String((err && err.message) || err) }; }

    if (!ollama.available) {
      return sendJSON(res, 503, {
        error: `The local model tier cannot run. ${ollama.error || 'Ollama is not reachable on this machine.'} The data-only artifact is still available.`,
        tier: 'local',
        fallbackTier: 'template',
      });
    }
    const names = (ollama.models || []).map((m) => m.name);
    if (localModel && !names.includes(localModel) && !names.some((n) => n.split(':')[0] === localModel.split(':')[0])) {
      return sendJSON(res, 400, {
        error: `ollama does not have a model called "${localModel}". Installed: ${names.join(', ') || 'none'}.`,
        tier: 'local',
        models: names,
      });
    }
    if (!localModel) localModel = ollama.defaultModel;
  }

  const jobId = jobslib.newJobId();
  const stagingPath = stagingPathFor(project.id, jobId);

  const job = jobslib.create({
    projectId: project.id,
    projectName: project.name,
    kind,
    tier,
    model: tier === 'authored' ? model : (tier === 'local' ? localModel : null),
    audience,
    stagingPath,
    suggestedFilename: jobslib.filenameForKind(kind),
    jobId,
  });

  // Respond immediately; the brief and the subprocess run behind the response.
  sendJSON(res, 202, forgeJobJSON(job));

  generate.pruneStaging(FORGE_DIR).catch(() => {});

  (async () => {
    jobslib.appendProgress(job.id,
      kind === 'design' ? `gathering ${project.name}'s recorded reasoning`
        : kind === 'code' ? `mapping ${project.name}'s code surface`
          : kind === 'system' ? `mapping ${project.name}'s components, stores and seams`
          : `gathering facts about ${project.name}`);
    let brief;
    try {
      brief = await brieflib.buildBrief(project, { audience, kind });
    } catch (err) {
      return jobslib.update(job.id, {
        state: 'failed',
        errorKind: 'brief',
        error: `the repository brief could not be built: ${(err && err.message) || err}`,
      });
    }
    if (jobslib.get(job.id) && jobslib.get(job.id).state === 'cancelled') return;
    if (kind === 'system' && brief.code && brief.design) {
      const c = brief.code;
      const d = brief.design;
      jobslib.appendProgress(job.id,
        `brief ready: ${c.imports.length} external librar(ies), ${c.hosts.length} external host(s), `
        + `${c.envVars.length} environment variable(s), ${d.designDocs.length} design document(s), `
        + `${d.constants.length} constant(s)`);
    } else if (kind === 'code' && brief.code) {
      const c = brief.code;
      jobslib.appendProgress(job.id,
        `brief ready: ${c.imports.length} external librar(ies), ${c.constructs.length} construct(s), `
        + `${c.hosts.length} external host(s), ${c.envVars.length} environment variable(s)`);
    } else if (kind === 'design' && brief.design) {
      const d = brief.design;
      jobslib.appendProgress(job.id,
        `brief ready: ${d.designDocs.length} design document(s), ${d.rationale.length} explanatory comment(s), `
        + `${d.constants.length} constant(s) (${d.undocumentedConstants} undocumented), `
        + `${d.commitRationale.length} commit message(s) with a body`);
    } else {
      jobslib.appendProgress(job.id, `brief ready: ${brief.composition.fileCount} files, ${brief.prose.length} existing document(s)`);
    }
    const parts = (brief.coverageMap && brief.coverageMap.parts) || [];
    if (parts.length) {
      jobslib.appendProgress(job.id,
        `coverage map: ${parts.length} part(s) to address, ${parts.filter((p) => p.importance === 'core').length} of them core`);
    }
    generate.startGeneration({
      project, brief, kind, tier, audience, jobId: job.id, stagingPath,
      model: tier === 'local' ? localModel : model,
    });
  })().catch((err) => {
    console.error('[forge] generate failed:', (err && err.stack) || err);
    jobslib.update(job.id, { state: 'failed', errorKind: 'internal', error: String((err && err.message) || err) });
  });
}

/* ---- GET /api/forge/job/:id/stream -------------------------------- */

function forgeStream(req, res, job) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  let unsubscribe = null;
  let pingTimer = null;

  const send = (event, data) => {
    if (closed) return;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch {
      cleanup();
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (unsubscribe) { try { unsubscribe(); } catch { /* ignore */ } unsubscribe = null; }
    try { res.end(); } catch { /* ignore */ }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
  res.on('close', cleanup);

  // Replay current state so a reconnecting client is never behind.
  send('hello', { ok: true, job: forgeJobJSON(job) });

  pingTimer = setInterval(() => send('ping', {}), FORGE_PING_MS);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();

  if (jobslib.isTerminal(job.state)) {
    send(job.state === 'done' ? 'done' : 'failed', forgeJobJSON(job));
    return cleanup();
  }

  unsubscribe = jobslib.subscribe(job.id, (event, updated) => {
    if (closed) return;
    if (event === 'done' || event === 'failed') {
      send(event, forgeJobJSON(updated));
      cleanup();
    } else {
      send('progress', forgeJobJSON(updated));
    }
  });
}

/* ---- GET /api/forge/job/:id/preview -------------------------------- */

async function forgePreview(req, res, job) {
  if (job.state !== 'done' || !job.stagingPath) return sendError(res, 404, 'not ready');

  let st;
  try { st = await fsp.stat(job.stagingPath); } catch { return sendError(res, 404, 'not found'); }
  if (!st.isFile()) return sendError(res, 404, 'not found');

  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': st.size,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(job.stagingPath);
  stream.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
  stream.pipe(res);
}

/* ---- POST /api/forge/job/:id/save ---------------------------------- */

/**
 * Copy the staged artifact into the user's project.
 *
 * This is the only place Ground Control writes outside `.forge/`, so every guard runs
 * here: `.html` only, the three path gates from `resolveInside()` (syntactic,
 * post-resolve, post-realpath), and a hard 409 when the destination exists and
 * `overwrite` was not passed.
 */
async function forgeSave(req, res, job) {
  if (job.state !== 'done' || !job.stagingPath) {
    return sendError(res, 409, 'this job has no finished artifact to save');
  }

  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const project = await findProject(job.projectId);
  if (!project) return sendError(res, 404, 'unknown project');

  const filename = typeof body.filename === 'string' && body.filename.trim()
    ? body.filename.trim()
    : (job.suggestedFilename || 'ONBOARDING.html');

  // Gate 0: extension. Only ever `.html`, so a save can never overwrite source.
  if (!/\.html$/i.test(filename)) {
    return sendError(res, 403, 'only .html destinations are allowed');
  }

  // Gate 0b: shape. Percent-encoding is rejected outright rather than decoded,
  // `..%2f..%2fevil.html` is contained by the gates below either way, but it
  // has no business becoming a literal filename in someone's repository.
  if (filename.length > 200 || /%|\\|\0/.test(filename)) {
    return sendError(res, 403, 'invalid filename');
  }
  const segs = filename.split('/').filter((s) => s !== '');
  if (!segs.length || segs.length > 4
      || !segs.every((s) => /^[A-Za-z0-9_][A-Za-z0-9._ -]*$/.test(s) && s !== '..')
      || !/^[A-Za-z0-9_][A-Za-z0-9._ -]*\.html$/i.test(segs[segs.length - 1])) {
    return sendError(res, 403, 'invalid filename');
  }

  // Gates 1–3: syntactic, post-path.resolve, post-fs.realpath: the same
  // resolveInside() used by /api/doc. Rejects `..`, absolute paths and
  // symlinks that escape the project root.
  let dest;
  try {
    dest = resolveInside(project.path, filename);
  } catch {
    return sendError(res, 403, 'forbidden path');
  }

  // Belt and braces: the resolved destination must still be inside the project
  // and must not be inside the staging directory.
  const projectReal = (() => { try { return fs.realpathSync(project.path); } catch { return path.resolve(project.path); } })();
  if (dest !== projectReal && !path.resolve(dest).startsWith(projectReal + path.sep)
      && !path.resolve(dest).startsWith(path.resolve(project.path) + path.sep)) {
    return sendError(res, 403, 'forbidden path');
  }

  let html;
  try { html = await fsp.readFile(job.stagingPath, 'utf8'); }
  catch { return sendError(res, 410, 'the staged artifact is no longer available'); }

  let existing = null;
  try {
    const st = await fsp.stat(dest);
    if (st.isDirectory()) return sendError(res, 403, 'destination is a directory');
    existing = { sizeBytes: st.size, mtimeISO: new Date(st.mtimeMs).toISOString() };
  } catch { /* does not exist: the happy path */ }

  if (existing && body.overwrite !== true) {
    return sendJSON(res, 409, { error: 'exists', existing });
  }

  try {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, html, 'utf8');
  } catch (err) {
    return sendError(res, 500, `could not write the file: ${(err && err.message) || err}`);
  }

  const bytes = Buffer.byteLength(html, 'utf8');
  const relPosix = path.relative(project.path, dest).split(path.sep).join('/');
  jobslib.update(job.id, { savedTo: dest });

  // Refresh the scan so the new artifact shows up in `docs` immediately.
  getScan(true).catch(() => {});

  sendJSON(res, 200, {
    savedTo: dest,
    relativePath: relPosix,
    projectId: project.id,
    bytes,
    overwrote: Boolean(existing),
  });
}


/* ================================================================== *
 * GROUND_CONTROL WORKBENCH: open, hop, and watch (CONTRACT-WORKBENCH.md)
 *
 * Appended below Forge. Nothing above was restructured; `route()` gained one
 * dispatch line for `/api/editors`, `/api/open` and `/api/agents`, the two
 * project payload sites gained an `await withAgents(...)`, and `handleStream()`
 * gained a watcher registration so a project gaining or losing a live agent
 * re-emits `projects` on the existing 800 ms debounce.
 *
 * Safety posture:
 *   §3: Ground Control OBSERVES agents, with exactly one exception: POST
 *        /api/agents/stop sends SIGTERM to a session, under the four guards in
 *        CONTRACT-WORKBENCH.md §3a (the pid must already be attributed to the
 *        project; it is re-verified against a live ps/lsof immediately before
 *        the signal; the session Ground Control itself runs from is refused; SIGTERM
 *        only, never SIGKILL). Nothing else here signals a process, nothing
 *        writes anywhere under ~/.claude, and no endpoint returns raw
 *        transcript content.
 *   §2: /api/open executes a local application with a user-supplied path. It
 *        runs execFile with an argv array (never a shell string) and puts the
 *        target through the same three gates as /api/doc: syntactic,
 *        post-path.resolve, post-fs.realpath: anchored on the project's own
 *        watched folder (`anchorFor`).
 * ================================================================== */

import * as agentslib from './lib/agents.js';
import * as editorslib from './lib/editors.js';

/**
 * PIDs an agent sweep must not report as the user's own agents: the `claude`
 * processes Ground Control itself is running. Forge runs one per generation
 * and Comms runs one per turn, both with their cwd inside the project being
 * worked on, which to `ps` and `lsof` is exactly what an agent you opened
 * yourself looks like. Both are shown by the panel that started them.
 */
function agentExcludePids() {
  const pids = new Set();
  try { for (const p of generate.forgePids()) pids.add(p); } catch { /* best effort */ }
  try { for (const p of commslib.commsPids()) pids.add(p); } catch { /* comms may not be loaded yet */ }
  return pids;
}

/** Agent sweep budget. Overrun returns partial data rather than a slow scan. */
const AGENT_BUDGET_MS = 1500;
/** How often the SSE watcher re-checks which projects have live agents. */
const AGENT_POLL_MS = 5000;

/* ---- folding Activity into the project payloads -------------------- */

/**
 * Add an `agent` field to every ProjectSummary in a `/api/projects` payload.
 * Best-effort by construction: a failed or over-budget sweep returns the
 * payload untouched rather than delaying or breaking the response.
 */
async function withAgents(payload) {
  if (!payload || !Array.isArray(payload.projects)) return payload;
  let map;
  try {
    map = await agentslib.agentActivity(payload.projects, {
      budgetMs: AGENT_BUDGET_MS,
      excludePids: agentExcludePids(),      // never report our own children as the user's agents
    });
  } catch (err) {
    console.error('[workbench] agent sweep failed:', (err && err.message) || err);
    return payload;
  }
  return Object.assign({}, payload, {
    agentScannedAt: map.scannedAt || null,
    agentBudgetExceeded: Boolean(map.budgetExceeded),
    forgeFolded: true,
    projects: payload.projects.map((p) => Object.assign({}, p, {
      agent: map.get(p.id) || null,
      forge: forgeStateFor(p.id),
    })),
  });
}

/**
 * Is Forge building something for this project right now?
 *
 * Folded into the grid payload so the dashboard can show a project being
 * documented without the client having to hold a job subscription for every
 * card. Null when nothing is running: the common case, and cheap.
 */
function forgeStateFor(projectId) {
  let job = null;
  try { job = jobslib.runningForProject(projectId); } catch { job = null; }
  if (!job) return null;
  const last = job.progress && job.progress.length
    ? job.progress[job.progress.length - 1]
    : null;
  return {
    running: true,
    jobId: job.id,
    kind: job.kind || 'onboarding',
    tier: job.tier,
    state: job.state,
    phase: last ? last.text : null,
  };
}

/** The same fold for a single ProjectSummary / detail object. */
async function withAgent(summary) {
  if (!summary) return summary;
  try {
    const map = await agentslib.agentActivity([summary], {
      budgetMs: AGENT_BUDGET_MS,
      excludePids: agentExcludePids(),
    });
    return Object.assign({}, summary, { agent: map.get(summary.id) || null });
  } catch {
    return summary;
  }
}

/* ---- SSE: re-emit when a project gains or loses a live agent -------- */

const agentWatchers = new Set();
let agentPollTimer = null;
let agentSignature = null;

/**
 * The fingerprint the poller diffs to decide whether to push a fresh payload.
 *
 * It must cover every agent field the grid actually renders. It used to be the
 * `live` count alone, which made the indicator impossible to turn OFF: when a
 * session finishes its turn the process is still alive, so `live` stays 1 and
 * only `state` (working -> open) and `active` (1 -> 0) change. The signature
 * did not move, the poller concluded nothing had happened, and the card kept
 * claiming an agent was working until some unrelated filesystem event happened
 * to trigger a rescan. The same omission is why it only turned ON after a
 * rescan too.
 *
 * `currentAction` is deliberately excluded. It changes on every transcript
 * write, so including it would force a full rescan on every 5s poll for the
 * whole time an agent is working. It refreshes on the next payload anyway, and
 * a working agent is editing files, which triggers the watcher on its own.
 */
function agentSigOf(map) {
  const bits = [];
  for (const [id, a] of map) {
    const x = a || {};
    bits.push(`${id}:${x.state || 'none'}:${x.live || 0}:${x.active || 0}:${x.parked || 0}`);
  }
  bits.sort();
  return bits.join('|');
}

async function pollAgentState() {
  try {
    const payload = await getScan(false);
    const map = await agentslib.agentActivity(payload.projects, {
      budgetMs: AGENT_BUDGET_MS, fresh: true, excludePids: agentExcludePids(),
    });
    const sig = agentSigOf(map);
    if (agentSignature !== null && sig !== agentSignature) {
      for (const cb of agentWatchers) {
        try { cb(); } catch { /* one bad listener must not stop the rest */ }
      }
    }
    agentSignature = sig;
  } catch { /* never let the poller throw */ }
}

/**
 * Register an SSE connection's change callback. Returns an unsubscribe.
 * The poller only runs while at least one client is listening.
 */
function workbenchWatchAgents(cb) {
  if (typeof cb !== 'function') return () => {};
  agentWatchers.add(cb);
  if (!agentPollTimer) {
    agentPollTimer = setInterval(() => { pollAgentState(); }, AGENT_POLL_MS);
    if (typeof agentPollTimer.unref === 'function') agentPollTimer.unref();
    pollAgentState();
  }
  return () => {
    agentWatchers.delete(cb);
    if (!agentWatchers.size && agentPollTimer) {
      clearInterval(agentPollTimer);
      agentPollTimer = null;
      agentSignature = null;
    }
  };
}

/* ---- router -------------------------------------------------------- */

async function handleWorkbench(req, res, pathname, query) {
  if (pathname === '/api/editors') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return workbenchEditors(res, query);
  }

  if (pathname === '/api/open') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return workbenchOpen(req, res);
  }

  if (pathname === '/api/agents') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return workbenchAgents(res, query);
  }

  // The one mutating agent route (CONTRACT-WORKBENCH.md §3). Checked before
  // the read-only prefix match below, which would otherwise 405 it.
  if (pathname === '/api/agents/stop') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return workbenchAgentStop(req, res);
  }

  if (pathname.startsWith('/api/agents/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    const id = safeDecode(pathname.slice('/api/agents/'.length));
    if (id === null) return sendError(res, 400, 'bad request');
    return workbenchAgentDetail(res, id);
  }

  return sendError(res, 404, 'unknown endpoint');
}


/* ---- POST /api/agents/stop ----------------------------------------- *
 * CONTRACT-WORKBENCH.md §3: the one place Ground Control signals a process.
 *
 * Everything else in the Workbench observes. This endpoint deliberately does
 * not, so it carries the guards that the "never signal" rule used to provide:
 *
 *   1. The pid must be one Ground Control itself currently attributes to the named
 *      project. A caller cannot nominate an arbitrary pid.
 *   2. The pid is re-verified immediately before the signal: still alive,
 *      still a `claude` binary, still with its cwd inside that project. A pid
 *      recycled between the sweep and the click is the one way this could hit
 *      an unrelated process, and this closes it.
 *   3. The session Ground Control is running from is never signalled. Killing it
 *      would kill whatever is asking for the kill.
 *   4. SIGTERM only. Claude Code flushes its transcript on term; SIGKILL would
 *      drop the current turn's work, and no button here escalates to it.
 * ------------------------------------------------------------------- */

async function workbenchAgentStop(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const id = typeof body.id === 'string' ? body.id : '';
  const pid = Number(body.pid);
  if (!id) return sendError(res, 400, 'id is required');
  if (!Number.isInteger(pid) || pid <= 1) return sendError(res, 400, 'a valid pid is required');

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  // Guard 1: Ground Control must already believe this pid belongs to this project.
  let map;
  try {
    map = await agentslib.agentActivity([project], {
      budgetMs: AGENT_BUDGET_MS, fresh: true, excludePids: agentExcludePids(),
    });
  } catch (err) {
    return sendError(res, 500, `could not read agent state: ${(err && err.message) || err}`);
  }
  const activity = map.get(project.id);
  const known = activity && (activity.processes || []).find((p) => p.pid === pid);
  if (!known) {
    return sendJSON(res, 409, {
      error: 'That process is not one of the agents Ground Control currently sees in this project. It may have already exited: refresh and try again.',
      pid,
    });
  }

  // Guard 3: never signal the session Ground Control is being operated from.
  if (known.isSelf) {
    return sendJSON(res, 409, {
      error: 'That is the Claude Code session Ground Control is running from. Stopping it would end the session asking for it, so Ground Control will not signal it.',
      pid,
      isSelf: true,
    });
  }

  // Guard 2: re-verify the pid right now, immediately before signalling.
  const ok = await agentslib.verifyAgentPid(pid, project.path);
  if (!ok.ok) {
    return sendJSON(res, 409, { error: ok.reason, pid });
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    const code = err && err.code;
    if (code === 'ESRCH') return sendJSON(res, 409, { error: 'That process has already exited.', pid });
    if (code === 'EPERM') return sendJSON(res, 403, { error: 'Not permitted to signal that process.', pid });
    return sendError(res, 500, `could not stop the process: ${(err && err.message) || err}`);
  }

  return sendJSON(res, 200, {
    stopped: true,
    pid,
    projectId: project.id,
    signal: 'SIGTERM',
    note: 'SIGTERM sent. Claude Code exits on its own terms; if the process is mid-turn it may take a few seconds to go.',
  });
}

/* ---- GET /api/editors ---------------------------------------------- */

async function workbenchEditors(res, query) {
  const id = query ? query.get('id') : null;
  let editors;
  try {
    if (id) {
      const project = await findProject(id);
      if (!project) return sendError(res, 404, 'unknown project');
      editors = editorslib.editorsForProject(project.path);
    } else {
      editors = editorslib.detectEditors().map((e) => Object.assign({}, e));
    }
  } catch (err) {
    console.error('[workbench] editor detection failed:', (err && err.message) || err);
    editors = [];
  }
  return sendJSON(res, 200, { editors });
}

/* ---- POST /api/open ------------------------------------------------ */

/**
 * Open a project (or one file inside it) in a local editor.
 *
 * 403 a path that escapes the project, 404 an unknown project/editor/file,
 * 409 an editor that is not available here.
 */
async function workbenchOpen(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const id = typeof body.id === 'string' ? body.id : '';
  if (!id) return sendError(res, 400, 'id is required');

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  const editorId = typeof body.editor === 'string' && body.editor ? body.editor : 'vscode';
  const available = editorslib.editorsForProject(project.path);
  const editor = available.find((e) => e.id === editorId);
  if (!editor) return sendError(res, 404, 'unknown editor');
  if (!editor.available) {
    return sendError(res, 409, editor.note || `${editor.name} is not available on this machine`);
  }

  /* Gate 1–3 on the project directory itself: it must resolve, and realpath,
   * inside the folder it was scanned from. For a project added on its own that
   * folder is its parent, so the guard is the same shape either way, and a
   * project belonging to no registered source cannot be opened at all. */
  const anchor = anchorFor(project);
  if (!anchor) return sendError(res, 403, 'forbidden path');
  let projectAbs;
  try {
    const rel = path.relative(anchor, project.path);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new PathError('forbidden path');
    projectAbs = resolveInside(anchor, rel.split(path.sep).join('/'));
  } catch {
    return sendError(res, 403, 'forbidden path');
  }

  /* Gate 1–3 on the optional file, anchored on the project. Identical to the
   * guard /api/doc uses: rejects `..`, absolute paths and escaping symlinks. */
  let fileAbs = null;
  if (body.file != null) {
    if (typeof body.file !== 'string' || !body.file) return sendError(res, 400, 'file must be a string');
    try {
      fileAbs = resolveInside(project.path, body.file);
    } catch (err) {
      return sendError(res, err instanceof PathError ? 403 : 400, 'forbidden path');
    }
    let st;
    try { st = await fsp.stat(fileAbs); } catch { return sendError(res, 404, 'not found'); }
    if (!st.isFile()) return sendError(res, 404, 'not found');
  }

  const line = Number.isFinite(Number(body.line)) && Number(body.line) > 0
    ? Math.min(Math.floor(Number(body.line)), 1_000_000)
    : null;

  let result;
  try {
    result = await editorslib.openIn(editor.id, projectAbs, { root: anchor, file: fileAbs, line });
  } catch (err) {
    return sendError(res, 500, `the editor could not be launched: ${(err && err.message) || err}`);
  }
  if (!result.ok) return sendError(res, result.status || 500, result.error || 'the editor could not be launched');

  return sendJSON(res, 200, { ok: true, opened: result.opened, editor: result.editor });
}

/* ---- GET /api/agents ----------------------------------------------- */

async function workbenchAgents(res, query) {
  const payload = await getScan(query && query.get('fresh') === '1');
  let map;
  try {
    map = await agentslib.agentActivity(payload.projects, {
      budgetMs: AGENT_BUDGET_MS,
      excludePids: agentExcludePids(),      // never report our own children as the user's agents
    });
  } catch (err) {
    console.error('[workbench] agent sweep failed:', (err && err.message) || err);
    return sendJSON(res, 200, { activity: {}, scannedAt: new Date().toISOString(), budgetExceeded: true });
  }
  const activity = {};
  for (const [id, a] of map) activity[id] = a;
  return sendJSON(res, 200, {
    activity,
    scannedAt: map.scannedAt || new Date().toISOString(),
    budgetExceeded: Boolean(map.budgetExceeded),
  });
}

/* ---- GET /api/agents/:id ------------------------------------------- */

async function workbenchAgentDetail(res, id) {
  if (!id) return sendError(res, 404, 'unknown project');
  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');
  let detail;
  try {
    detail = await agentslib.projectAgentDetail(project);
  } catch (err) {
    console.error('[workbench] agent detail failed:', (err && err.message) || err);
    return sendError(res, 500, 'agent detail unavailable');
  }
  return sendJSON(res, 200, Object.assign({ projectId: project.id, projectName: project.name }, detail));
}




/* ================================================================== *
 * GROUND_CONTROL COMMS: talk to an agent about one project (CONTRACT-COMMS.md §4)
 *
 * Appended below Workbench. Nothing above was restructured; `route()` gained
 * one dispatch block for `/api/comms/`, and the agent sweeps' `excludePids`
 * gained Comms' own children through `agentExcludePids()`.
 *
 * Safety posture, and it is the strongest in this file:
 *
 *   §3: a Comms agent is a FULL agent. It edits files and runs commands in the
 *        project it is pointed at. That is what the user asked for, and it is
 *        why every route below is LOOPBACK-ONLY without exception, including
 *        the read ones. `server.listen(port)` binds every interface, so the
 *        dashboard is reachable from the rest of the network; an endpoint that
 *        spawns a shell-capable agent must not be. Sources draws this line for
 *        read access. Comms draws it for everything.
 *   §3a: the project must be one Ground Control currently watches, resolved
 *        through `findProject`, and the agent's cwd is that project's own path.
 *        A caller cannot nominate a directory.
 *   §4: transcripts are the user's conversations. Nothing here writes under
 *        ~/.claude, and closing a chat forgets Ground Control's record of it
 *        and touches nothing on disk.
 * ================================================================== */

import * as commslib from './lib/comms.js';

const COMMS_PING_MS = 25000;

/* CONTRACT-COMMS.md §4a: a `kill -9` on this server gets past the shutdown
 * hook, and a chat's child is in its own process group, so it survives. This
 * is where that is found and stopped. */
try {
  // Beside sources.json, so `--config` isolates it (a demo or test server must
  // never hydrate, and so reap, the real store's running turns).
  commslib.setStoreFile(commslib.storePathFor(SOURCES.file));
  const rec = commslib.hydrate();
  if (rec.restored || rec.reaped) {
    console.log(`[comms] restored ${rec.restored} chat(s)`
      + (rec.interrupted ? `, ${rec.interrupted} interrupted by the restart` : '')
      + (rec.reaped ? `, stopped ${rec.reaped} agent(s) that outlived the last server` : ''));
  }
} catch (err) {
  console.error('[comms] chat restore failed:', (err && err.message) || err);
}

/**
 * Loopback-only, and the message says why rather than just refusing. See the
 * banner above: this is the one part of Ground Control that can change files
 * and run commands, so it is available exactly where the person who owns the
 * machine is sitting.
 */
const COMMS_LOCAL_ONLY =
  'Chats can only be opened from the machine Ground Control is running on: a chat can edit files and run commands.';

async function handleComms(req, res, pathname) {
  if (!isLocalRequest(req)) return sendError(res, 403, COMMS_LOCAL_ONLY);

  const rest = pathname.slice('/api/comms/'.length);

  if (rest === 'status') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return commsStatus(res);
  }

  if (rest === 'start') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return commsStart(req, res);
  }

  if (rest.startsWith('project/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    const id = safeDecode(rest.slice('project/'.length));
    if (id === null) return sendError(res, 400, 'bad request');
    return sendJSON(res, 200, {
      projectId: id,
      chats: commslib.listForProject(id).map(commslib.summaryJSON),
    });
  }

  if (rest.startsWith('chat/')) {
    const parts = rest.slice('chat/'.length).split('/');
    const chatId = safeDecode(parts[0] || '');
    if (!chatId) return sendError(res, 400, 'bad request');
    const action = parts[1] || '';

    const chat = commslib.get(chatId);
    if (!chat) return sendError(res, 404, 'unknown chat');

    if (!action) {
      if (req.method === 'GET' || req.method === 'HEAD') return sendJSON(res, 200, commslib.toJSON(chat));
      if (req.method === 'DELETE') return sendJSON(res, 200, { ok: true, closed: chatId, chat: commslib.summaryJSON(commslib.remove(chatId)) });
      return sendError(res, 405, 'method not allowed');
    }
    if (action === 'send') {
      if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
      return commsSend(req, res, chat);
    }
    if (action === 'stop') {
      if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
      return sendJSON(res, 200, commslib.toJSON(commslib.stop(chatId, 'stopped from the dashboard')));
    }
    if (action === 'queue' && parts[2]) {
      // Take back a message that is still waiting to be sent.
      if (req.method !== 'DELETE') return sendError(res, 405, 'method not allowed');
      try { return sendJSON(res, 200, commslib.toJSON(commslib.unqueue(chatId, safeDecode(parts[2]) || ''))); }
      catch (err) { return sendError(res, err.status || 500, err.message || 'could not remove it'); }
    }
    if (action === 'stream') {
      if (req.method !== 'GET') return sendError(res, 405, 'method not allowed');
      return commsStream(req, res, chat);
    }
    return sendError(res, 404, 'unknown endpoint');
  }

  return sendError(res, 404, 'unknown endpoint');
}

/* ---- GET /api/comms/status ----------------------------------------- */

function commsStatus(res) {
  let claude = { available: false, version: null };
  try { claude = generate.claudeAvailable(); } catch { /* reported as unavailable */ }
  sendJSON(res, 200, {
    available: Boolean(claude.available),
    version: claude.version || null,
    models: commslib.MODELS,
    defaultModel: commslib.DEFAULT_MODEL,
    maxConcurrent: commslib.MAX_CONCURRENT,
    promptMax: commslib.PROMPT_MAX,
    timeoutMinutes: Math.round(commslib.TURN_TIMEOUT_MS / 60000),
    running: commslib.running().map(commslib.summaryJSON),
    // Said plainly wherever it shows, per contract §3.
    permissionNote: 'A chat agent works in the project folder with permissions bypassed: it can read, edit and create files, and run commands. Stop it any time.',
    billingNote: 'Chats run through your authenticated Claude CLI and count toward your Claude subscription.',
  });
}

/* ---- POST /api/comms/start ----------------------------------------- *
 * Body: { projectId, sessionId?, model? }
 *
 * `sessionId` continues an existing session. It is passed to the CLI as an id
 * and nothing else: no path is built from it here, and a wrong one fails as a
 * missing session rather than reaching anything it should not.
 * ------------------------------------------------------------------- */

async function commsStart(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const projectId = typeof body.projectId === 'string' ? body.projectId : '';
  if (!projectId) return sendError(res, 400, 'projectId is required');

  // Guard §3a: the agent's cwd is a project Ground Control currently watches,
  // taken from the scan, never from the request.
  const project = await findProject(projectId);
  if (!project) return sendError(res, 404, 'unknown project');

  const sessionId = typeof body.sessionId === 'string' && /^[A-Za-z0-9._-]{6,200}$/.test(body.sessionId)
    ? body.sessionId
    : null;
  if (body.sessionId && !sessionId) return sendError(res, 400, 'that is not a session id');

  let chat;
  try {
    chat = commslib.startChat({
      project,
      resumeSessionId: sessionId,
      model: typeof body.model === 'string' ? body.model : null,
    });
  } catch (err) {
    return sendError(res, err.status || 500, err.message || 'the chat could not be opened');
  }
  return sendJSON(res, 201, commslib.toJSON(chat));
}

/* ---- POST /api/comms/chat/:id/send ---------------------------------- */

async function commsSend(req, res, chat) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  // The project must still be watched. Removing a folder is how you revoke
  // this, so a chat against a folder that is gone must not still run in it.
  const project = await findProject(chat.projectId);
  if (!project) return sendError(res, 409, 'that project is no longer being watched');

  try {
    const { turn, queued } = commslib.send(chat.id, body.text);
    return sendJSON(res, 202, { chat: commslib.toJSON(chat), turnId: turn.id, queued: Boolean(queued) });
  } catch (err) {
    return sendError(res, err.status || 500, err.message || 'the message could not be sent');
  }
}

/* ---- GET /api/comms/chat/:id/stream -------------------------------- *
 * One SSE stream per open chat. `hello` replays the whole chat so a client
 * that reconnects mid-turn is never behind, then `delta` carries the live tail
 * of the current sentence and `turn` the settled structure.
 * ------------------------------------------------------------------- */

function commsStream(req, res, chat) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  let unsubscribe = null;
  let pingTimer = null;

  const send = (event, data) => {
    if (closed) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
    catch { cleanup(); }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    if (unsubscribe) { try { unsubscribe(); } catch { /* ignore */ } unsubscribe = null; }
    try { res.end(); } catch { /* ignore */ }
  };

  req.on('close', cleanup);
  req.on('error', cleanup);
  res.on('error', cleanup);
  res.on('close', cleanup);

  send('hello', { ok: true, chat: commslib.toJSON(chat) });

  pingTimer = setInterval(() => send('ping', {}), COMMS_PING_MS);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();

  // The stream stays open on an idle chat: the next message reuses it rather
  // than reconnecting, which is what keeps the first token fast.
  unsubscribe = commslib.subscribe(chat.id, (event, updated, turn) => {
    if (closed) return;
    if (event === 'delta') return send('delta', { turnId: turn.id, partial: turn.partial || '' });
    if (event === 'settled') return send('settled', commslib.toJSON(updated));
    if (event === 'chat') return send('chat', commslib.toJSON(updated));
    send('turn', { chat: commslib.summaryJSON(updated), turn: commslib.turnJSON(turn) });
  });
}


/* ================================================================== *
 * GROUND_CONTROL RECLAIM: flag and remove dead folders (CONTRACT-RECLAIM.md §5)
 *
 * Appended below Workbench. Nothing above was restructured; `route()` gained
 * one dispatch block for `/api/reclaim`.
 *
 * This is the only destructive endpoint in Ground Control. Its posture:
 *
 *   §0: Nothing is ever permanently deleted. `lib/reclaim.js` moves a folder
 *        to `~/.Trash` with `fs.rename`. There is no permanent-delete route,
 *        no query parameter that enables one, and no "empty trash".
 *   §3: Blockers are hard refusals. The assessment is re-run inside
 *        `trashProject()` at call time; a client-supplied assessment is never
 *        read, and any blocker returns 409 with the list.
 *   §4: One project per request. There is deliberately no bulk endpoint.
 *   §5: Both GET routes are pure reads: they scan and assess, and mutate
 *        nothing on disk.
 * ================================================================== */

import * as reclaimlib from './lib/reclaim.js';

async function handleReclaim(req, res, pathname, query) {
  /* GET /api/reclaim: every assessment, one agent sweep. */
  if (pathname === '/api/reclaim') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return reclaimAll(res, query);
  }

  const rest = pathname.slice('/api/reclaim/'.length);
  if (!rest) return sendError(res, 404, 'unknown endpoint');

  /* POST /api/reclaim/:id/trash */
  if (rest.endsWith('/trash')) {
    const id = safeDecode(rest.slice(0, -'/trash'.length));
    if (id === null) return sendError(res, 400, 'bad request');
    if (!id) return sendError(res, 404, 'unknown project');
    if (!reclaimIdIsPlain(id)) return sendError(res, 403, 'forbidden path');
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return reclaimTrash(req, res, id);
  }

  /* GET /api/reclaim/:id */
  if (rest.indexOf('/') !== -1) return sendError(res, 404, 'unknown endpoint');
  if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
  const id = safeDecode(rest);
  if (id === null) return sendError(res, 400, 'bad request');
  if (!id) return sendError(res, 404, 'unknown project');
  if (!reclaimIdIsPlain(id)) return sendError(res, 403, 'forbidden path');
  return reclaimOne(res, id);
}

/**
 * A project id is a slug. Anything that decodes into a path: a separator, a
 * `..` segment, a NUL: is refused outright rather than handed to a lookup,
 * so `/api/reclaim/..%2F..%2Fetc/trash` never even reaches the scan.
 */
function reclaimIdIsPlain(id) {
  if (typeof id !== 'string' || !id || id.length > 200) return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false;
  if (id === '.' || id === '..') return false;
  return true;
}

/* ---- GET /api/reclaim ---------------------------------------------- */

async function reclaimAll(res, query) {
  const payload = await getScan(query && query.get('fresh') === '1');
  let result;
  try {
    result = await reclaimlib.assessAll(payload.projects, { rootFor: anchorFor });
  } catch (err) {
    console.error('[reclaim] assessment failed:', (err && err.stack) || err);
    return sendError(res, 500, 'the reclaim assessment could not be run');
  }
  return sendJSON(res, 200, {
    root: primaryRoot(),
    sources: SOURCES.describeAll(),
    assessments: result.assessments,
    scannedAt: result.scannedAt,
  });
}

/* ---- GET /api/reclaim/:id ------------------------------------------ */

async function reclaimOne(res, id) {
  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');
  let assessment;
  try {
    assessment = await reclaimlib.assessProject(project, { root: anchorFor(project) });
  } catch (err) {
    console.error('[reclaim] assessment failed:', (err && err.stack) || err);
    return sendError(res, 500, 'the reclaim assessment could not be run');
  }
  return sendJSON(res, 200, assessment);
}

/* ---- POST /api/reclaim/:id/trash ----------------------------------- *
 *
 * The one destructive call. Everything that decides whether it proceeds lives
 * in `lib/reclaim.js` and runs again here, at call time: the assessment, the
 * typed-name match, and the three path gates. Nothing in the request body
 * influences any of them except `confirmName`, which is only ever compared for
 * equality against the project's real directory name.
 */

async function reclaimTrash(req, res, id) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  /* The three path gates, before anything else is even discussed: the target
   * must be a plain directory sitting directly in the folder it was scanned
   * from, not that folder itself, not nested, not a symlink, not Ground
   * Control. `trashProject()` runs the
   * identical check again; this one is here so the refusal is a 403 that names
   * the reason, rather than being folded into the blocker list. */
  const anchor = anchorFor(project);
  if (!anchor) return sendError(res, 403, 'forbidden path: this project belongs to no folder Ground Control watches');
  const gate = reclaimlib.checkDirectChild(anchor, project);
  if (!gate.ok) return sendError(res, 403, `forbidden path: ${gate.reason}`);

  const confirmName = typeof body.confirmName === 'string' ? body.confirmName : null;
  // Explicit override of the soft (judgement) blockers, so a folder that was
  // never flagged for reclamation can still be trashed by its owner. Hard
  // blockers ignore this entirely: see HARD_BLOCKERS in lib/reclaim.js.
  const force = body.force === true;

  let result;
  try {
    result = await reclaimlib.trashProject(project, { confirmName, root: anchor, force });
  } catch (err) {
    const status = Number(err && err.status) || 500;
    if (status === 409) {
      return sendJSON(res, 409, {
        error: err.message || 'this project cannot be removed',
        blockers: err.blockers || [],
        hardBlockers: err.hardBlockers || [],
        softBlockers: err.softBlockers || [],
        // Tells the client whether to offer an override at all.
        overridable: Boolean(err.overridable),
        assessment: err.assessment || null,
      });
    }
    if (status >= 500) console.error('[reclaim] trash failed:', (err && err.stack) || err);
    return sendError(res, status, (err && err.message) || 'the folder could not be moved to the Trash');
  }

  /* A project that WAS a source is now a source pointing at nothing. Drop the
   * registry entry too, so the dashboard does not keep a dead folder in its
   * list and offer to re-scan it forever. */
  if (project.sourceKind === 'project' && project.sourceId) {
    try { SOURCES.remove(project.sourceId); sourcesChanged(); }
    catch { /* already gone, or never a source: nothing to clean up */ }
  }

  // The project is gone from the root: make every other view agree.
  getScan(true).catch(() => {});

  return sendJSON(res, 200, {
    ok: true,
    trashedTo: result.trashedTo,
    manifest: result.manifest,
    restoreHint: 'Open the Trash and drag it back out to restore it.',
  });
}


/* ================================================================== *
 * GROUND_CONTROL SOURCES: watch any folder, anywhere (CONTRACT-SOURCES.md §3)
 *
 * Appended below Reclaim. Nothing above was restructured beyond replacing the
 * single global ROOT with the registry: `route()` gained one dispatch block,
 * the scan reads `SOURCES.all()`, and every path guard now anchors on the
 * folder a project was actually scanned from (`anchorFor`).
 *
 * Safety posture:
 *   §0: this API never writes into a watched folder and never deletes
 *        anything. Adding and removing a source edits one JSON file in
 *        `~/.ground-control/`; the folders themselves are untouched. Removing a
 *        source takes it off the dashboard, full stop.
 *   §1: a folder is inspected before it is accepted. System directories and
 *        the bare home directory are refused with a sentence that says why,
 *        rather than being accepted and then quietly walking 200k files.
 *   §2: the picker is read-only: `/api/browse` lists directory names, never
 *        file contents, and refuses to leave the filesystem it was given.
 * ================================================================== */

/**
 * These routes are loopback-only, and deliberately so.
 *
 * `server.listen(port)` binds every interface, so the dashboard is reachable
 * from the rest of the network. Reading a project someone chose to watch is
 * one thing; *choosing what gets watched* is another, because a source is a
 * grant of read access: point Ground Control at `~/Documents` and every file
 * under it becomes readable through /api/doc. Enumerating directories anywhere
 * on the disk (/api/browse) and popping a chooser on the user's screen
 * (/api/pick-folder) are the same class of thing.
 *
 * So: anyone can look at the dashboard, only this machine can change what it
 * looks at. Reading `/api/sources` stays open, since the header needs it.
 */
function isLocalRequest(req) {
  const addr = (req.socket && req.socket.remoteAddress) || '';
  if (!addr) return false;
  // ::ffff:127.0.0.1 is how a v4 loopback arrives on a dual-stack socket.
  const bare = addr.startsWith('::ffff:') ? addr.slice(7) : addr;
  return bare === '127.0.0.1' || bare === '::1' || bare === 'localhost'
    || bare.startsWith('127.');
}

const LOCAL_ONLY_MESSAGE =
  'Folders can only be added or removed from the machine Ground Control is running on.';

/** A source id is a slug. Anything that decodes into a path is refused. */
function sourceIdIsPlain(id) {
  if (typeof id !== 'string' || !id || id.length > 200) return false;
  if (id.includes('/') || id.includes('\\') || id.includes('\0')) return false;
  return id !== '.' && id !== '..';
}

function sourcesPayload(extra) {
  return Object.assign({
    sources: SOURCES.describeAll(),
    defaultRoot: DEFAULT_ROOT,
    homeDir: os.homedir(),
    configPath: SOURCES.file,
    configError: SOURCES.loadError || SOURCES.saveError || null,
    canPickFolder: process.platform === 'darwin',
  }, extra || {});
}

/** Turn a SourceError into its status + sentence; anything else is a 500. */
function sendSourceError(res, err) {
  const status = Number(err && err.status) || 500;
  if (status >= 500) console.error('[sources]', (err && err.stack) || err);
  const body = { error: (err && err.message) || 'the folder could not be added' };
  if (err && err.source) body.source = err.source;
  return sendJSON(res, status, body);
}

async function handleSources(req, res, pathname, query) {
  /* Everything here except reading the list back is loopback-only. */
  const readOnlyList = pathname === '/api/sources' && (req.method === 'GET' || req.method === 'HEAD');
  if (!readOnlyList && !isLocalRequest(req)) {
    return sendError(res, 403, LOCAL_ONLY_MESSAGE);
  }

  if (pathname === '/api/browse') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return sourcesBrowse(res, query);
  }

  if (pathname === '/api/pick-folder') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return sourcesPick(res);
  }

  if (pathname === '/api/sources') {
    if (req.method === 'GET' || req.method === 'HEAD') return sendJSON(res, 200, sourcesPayload());
    if (req.method === 'POST') return sourcesAdd(req, res);
    return sendError(res, 405, 'method not allowed');
  }

  const rest = pathname.slice('/api/sources/'.length);
  if (!rest) return sendError(res, 404, 'unknown endpoint');

  if (rest === 'inspect') {
    if (req.method === 'GET' || req.method === 'HEAD') return sourcesInspect(res, query.get('path'), query.get('kind'));
    if (req.method === 'POST') {
      let body;
      try { body = await readJsonBody(req); }
      catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }
      return sourcesInspect(res, body.path, body.kind);
    }
    return sendError(res, 405, 'method not allowed');
  }

  if (rest === 'locate') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return sourcesLocate(req, res);
  }

  if (rest === 'reorder') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    return sourcesReorder(req, res);
  }

  /* POST /api/sources/:id/remove: the same thing as DELETE, for clients that
   * would rather not send one. */
  if (rest.endsWith('/remove')) {
    const id = safeDecode(rest.slice(0, -'/remove'.length));
    if (id === null) return sendError(res, 400, 'bad request');
    if (req.method !== 'POST' && req.method !== 'DELETE') return sendError(res, 405, 'method not allowed');
    return sourcesRemove(res, id);
  }

  if (rest.indexOf('/') !== -1) return sendError(res, 404, 'unknown endpoint');

  const id = safeDecode(rest);
  if (id === null) return sendError(res, 400, 'bad request');
  if (req.method === 'DELETE') return sourcesRemove(res, id);
  if (req.method === 'POST' || req.method === 'PATCH') return sourcesUpdate(req, res, id);
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (!sourceIdIsPlain(id)) return sendError(res, 404, 'unknown folder');
    const s = SOURCES.byId(id);
    if (!s) return sendError(res, 404, 'unknown folder');
    return sendJSON(res, 200, { source: SOURCES.describe(s) });
  }
  return sendError(res, 405, 'method not allowed');
}

/* ---- GET /api/sources/inspect --------------------------------------- */

/**
 * What Ground Control makes of a folder, before anything is committed to. Pure read:
 * one stat and one directory listing.
 */
function sourcesInspect(res, target, kind) {
  if (typeof target !== 'string' || !target.trim()) {
    return sendError(res, 400, 'path is required');
  }
  const info = sourceslib.inspect(target, { kind: kind || undefined });
  const already = info.path ? SOURCES.all().find((s) => s.path === info.path) : null;
  return sendJSON(res, 200, Object.assign({}, info, {
    alreadyWatched: Boolean(already),
    watchedAs: already ? SOURCES.describe(already) : null,
  }));
}

/* ---- POST /api/sources ---------------------------------------------- */

async function sourcesAdd(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const target = typeof body.path === 'string' ? body.path : '';
  if (!target.trim()) return sendError(res, 400, 'path is required');
  if (body.kind !== undefined && body.kind !== 'root' && body.kind !== 'project') {
    return sendError(res, 400, 'kind must be "root" or "project"');
  }

  let added;
  try {
    added = SOURCES.add(target, { kind: body.kind, label: body.label });
  } catch (err) {
    return sendSourceError(res, err);
  }

  sourcesChanged();
  // Scan straight away so the response can say how many projects appeared.
  let projects = null;
  try {
    const payload = await getScan(true);
    projects = payload.projects.filter((p) => p.sourceId === added.source.id).length;
  } catch { /* the scan will catch up on its own */ }

  return sendJSON(res, 201, sourcesPayload({
    ok: true,
    source: SOURCES.describe(SOURCES.byId(added.source.id) || added.source),
    projectsAdded: projects,
    saved: !SOURCES.saveError,
  }));
}

/* ---- DELETE /api/sources/:id ---------------------------------------- *
 *
 * Takes the folder off the dashboard. It does not touch the folder, and there
 * is deliberately no route here that does: removing files is Reclaim's job,
 * behind its own typed-name confirmation.
 */
function sourcesRemove(res, id) {
  if (!sourceIdIsPlain(id)) return sendError(res, 404, 'unknown folder');
  let gone;
  try { gone = SOURCES.remove(id); }
  catch (err) { return sendSourceError(res, err); }

  sourcesChanged();
  getScan(true).catch(() => {});
  return sendJSON(res, 200, sourcesPayload({ ok: true, removed: gone }));
}

/* ---- POST /api/sources/:id ------------------------------------------ */

async function sourcesUpdate(req, res, id) {
  if (!sourceIdIsPlain(id)) return sendError(res, 404, 'unknown folder');
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  let updated;
  try { updated = SOURCES.update(id, { label: body.label, kind: body.kind }); }
  catch (err) { return sendSourceError(res, err); }

  sourcesChanged();
  getScan(true).catch(() => {});
  return sendJSON(res, 200, sourcesPayload({ ok: true, source: updated }));
}

/* ---- POST /api/sources/reorder -------------------------------------- */

async function sourcesReorder(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  try { SOURCES.reorder(body.ids); }
  catch (err) { return sendSourceError(res, err); }

  sourcesChanged();
  getScan(true).catch(() => {});
  return sendJSON(res, 200, sourcesPayload({ ok: true }));
}

/* ---- POST /api/sources/locate --------------------------------------- *
 *
 * The drag-and-drop fallback. A browser hands a dropped folder over as a name
 * with no path attached, so rather than refusing the drop, look the name up:
 * the folders already watched first, then a bounded sweep of the home
 * directory. Every hit is offered to the user for confirmation: nothing is
 * added on the strength of a guess.
 */
async function sourcesLocate(req, res) {
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return sendError(res, 400, 'name is required');
  if (name.length > 255 || name.includes('/') || name.includes('\0')) {
    return sendError(res, 400, 'that is not a folder name');
  }

  const searchFirst = [];
  for (const s of SOURCES.all()) {
    if (s.kind === 'root') searchFirst.push(s.path);
    else searchFirst.push(path.dirname(s.path));
  }
  searchFirst.push(DEFAULT_ROOT, os.homedir());

  let matches = [];
  try { matches = sourceslib.locateByName(name, { searchFirst }); }
  catch (err) { console.error('[sources] locate failed:', (err && err.message) || err); }

  const watched = new Set(SOURCES.all().map((s) => s.path));
  return sendJSON(res, 200, {
    name,
    matches: matches.map((abs) => Object.assign(
      sourceslib.inspect(abs),
      { alreadyWatched: watched.has(abs) },
    )),
  });
}

/* ---- GET /api/browse?path= ------------------------------------------ *
 *
 * The in-app folder picker: subdirectory names only. It reads no file
 * contents, follows no symlink it was not pointed at, and is the only way to
 * see outside a watched folder, which is the point, since choosing a new one
 * means looking somewhere Ground Control is not watching yet.
 */
function sourcesBrowse(res, query) {
  const target = query.get('path');
  let result;
  try { result = sourceslib.browse(target || os.homedir()); }
  catch (err) {
    console.error('[sources] browse failed:', (err && err.message) || err);
    return sendError(res, 500, 'that folder could not be listed');
  }
  if (!result.ok) return sendJSON(res, 404, result);
  const watched = new Set(SOURCES.all().map((s) => s.path));
  for (const e of result.entries) e.watched = watched.has(e.path);
  result.watched = watched.has(result.path);
  return sendJSON(res, 200, result);
}

/* ---- POST /api/pick-folder ------------------------------------------ *
 *
 * The real system folder chooser, through osascript. Ground Control runs on the
 * user's own machine, so the native picker is available and is far less
 * annoying than typing a path. Cancelling is a normal outcome, not an error.
 */
async function sourcesPick(res) {
  let picked;
  try { picked = await sourceslib.pickFolder(); }
  catch (err) {
    console.error('[sources] folder picker failed:', (err && err.message) || err);
    return sendError(res, 500, 'the folder picker could not be opened');
  }
  if (picked.cancelled) return sendJSON(res, 200, { ok: false, cancelled: true });
  if (!picked.ok) return sendJSON(res, picked.unsupported ? 501 : 500, picked);
  return sendJSON(res, 200, {
    ok: true,
    path: picked.path,
    inspect: sourceslib.inspect(picked.path),
  });
}

/* ============================================================================
 * COMPLETE: the one fact the user tells Ground Control (CONTRACT-COMPLETE.md)
 *
 * Appended, in the manner of every other feature here. The changes elsewhere in
 * this file are four lines: an import, the registry beside SOURCES, the fold in
 * `getScan()`, and one dispatch block in `route()`.
 *
 * Non-negotiables:
 *   §1: this is a declaration, not a measurement. Nothing here inspects the
 *       folder, and nothing here ever changes it. The mark lives entirely in
 *       Ground Control's own config directory; the project on disk is untouched.
 *   §3: marking is loopback-only, for the same reason adding a folder is: it
 *       writes to a file in the user's home directory.
 * ========================================================================= */

const COMPLETE_LOCAL_ONLY_MESSAGE =
  'Projects can only be marked complete from the machine Ground Control is running on.';
const ONGOING_LOCAL_ONLY_MESSAGE =
  'Projects can only be marked ongoing from the machine Ground Control is running on.';

async function handleComplete(req, res, pathname, kind) {
  const base = kind === 'ongoing' ? '/api/ongoing' : '/api/complete';
  /* Reading the list back is harmless; changing it is loopback-only. */
  const readOnlyList = pathname === base && (req.method === 'GET' || req.method === 'HEAD');
  if (!readOnlyList && !isLocalRequest(req)) {
    return sendError(res, 403, kind === 'ongoing' ? ONGOING_LOCAL_ONLY_MESSAGE : COMPLETE_LOCAL_ONLY_MESSAGE);
  }

  if (pathname === base) {
    if (req.method === 'GET' || req.method === 'HEAD') {
      return sendJSON(res, 200, kind === 'ongoing'
        ? {
          ongoing: MARKS.allOngoing(),
          count: MARKS.ongoingCount(),
          file: MARKS.file,
          saveError: MARKS.saveError || null,
        }
        : {
          completed: MARKS.all(),
          count: MARKS.count(),
          file: MARKS.file,
          saveError: MARKS.saveError || null,
        });
    }
    return sendError(res, 405, 'method not allowed');
  }

  const rest = pathname.slice(base.length + 1);
  if (!rest || rest.indexOf('/') !== -1) return sendError(res, 404, 'unknown endpoint');

  const id = safeDecode(rest);
  if (id === null) return sendError(res, 400, 'bad request');
  /* A project id is a slug. Anything that decodes into a path is refused
   * before it reaches a lookup, exactly as in Reclaim and Sources. */
  if (!sourceIdIsPlain(id)) return sendError(res, 404, 'unknown project');

  if (req.method === 'GET' || req.method === 'HEAD') return completeRead(res, id);
  if (req.method === 'POST' || req.method === 'PUT') return completeSet(req, res, id, kind, true);
  if (req.method === 'DELETE') return completeSet(req, res, id, kind, false);
  return sendError(res, 405, 'method not allowed');
}

async function completeRead(res, id) {
  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');
  return sendJSON(res, 200, completePayload(project));
}

/**
 * Set or clear the mark.
 *
 * A POST body of `{ "completed": false }` (or `{ "ongoing": false }` for the
 * other kind) is honoured, so a client that would rather send one method can.
 * Setting either mark clears the other; the payload carries both, so the
 * client can repaint whichever one just went away. The path written is the project's own, taken
 * from the scan: the request names a project, never a path, so there is no
 * user-supplied path to guard here at all.
 */
async function completeSet(req, res, id, kind, fallback) {
  let want = fallback;
  if (req.method === 'POST' || req.method === 'PUT') {
    let body;
    try { body = await readJsonBody(req); }
    catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }
    if (Object.prototype.hasOwnProperty.call(body, kind)) want = Boolean(body[kind]);
  }

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  const result = MARKS.setKind(project.path, kind, want);
  if (!result) return sendError(res, 400, 'that project has no path to mark');
  if (MARKS.saveError) {
    // The in-memory mark still applied, so say what happened rather than
    // pretending it worked or pretending it did not.
    console.error('[marks]', MARKS.saveError);
  }

  project.completed = result.completed;
  project.completedISO = result.completedISO;
  project.ongoing = result.ongoing;
  project.ongoingISO = result.ongoingISO;
  marksChanged();

  return sendJSON(res, 200, Object.assign(completePayload(project), {
    saveError: MARKS.saveError || null,
  }));
}

function completePayload(project) {
  return {
    id: project.id,
    name: project.name,
    path: project.path,
    completed: Boolean(project.completed),
    completedISO: project.completedISO || null,
    ongoing: Boolean(project.ongoing),
    ongoingISO: project.ongoingISO || null,
  };
}


/* ================================================================== *
 * GROUND_CONTROL RUN: one button that gets a project running
 *
 * Appended at the end. `route()` gained one dispatch line for `/api/run/`.
 *
 * Safety posture, the same as Comms and for the same reason: a run executes
 * commands on this machine. So every route is loopback-only, the folder comes
 * from the scan (`findProject`), never from the request, and the commands
 * come from lib/runner.js reading that folder's own files. A caller chooses
 * *which* detected start command by index and can never supply one.
 * ================================================================== */

import * as runnerlib from './lib/runner.js';
import { createAutofix } from './lib/autofix.js';

const RUN_PING_MS = 25000;
const RUN_LOCAL_ONLY =
  'Projects can only be run from the machine Ground Control is running on: running one executes its commands.';

try {
  // Beside sources.json, so `--config` isolates it exactly like Comms' store.
  runnerlib.setStoreFile(runnerlib.storePathFor(SOURCES.file));
  const reaped = runnerlib.reapOrphans();
  if (reaped) console.log(`[run] stopped ${reaped} process(es) left running by the last server`);
} catch (err) {
  console.error('[run] orphan check failed:', (err && err.message) || err);
}

for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
  process.on(sig, () => { try { runnerlib.stopAll(); } catch { /* ignore */ } });
}

/* Opening what a run serves: the system's own opener, an argv with a URL that
 * runner.js has already confined to localhost. GROUND_CONTROL_NO_BROWSER
 * turns it off, which the test helpers set. */
if (!process.env.GROUND_CONTROL_NO_BROWSER) {
  runnerlib.setOpener((url) => {
    const cmd = process.platform === 'darwin' ? ['open', url]
      : process.platform === 'win32' ? ['cmd', '/c', 'start', '', url] : ['xdg-open', url];
    execFile(cmd[0], cmd.slice(1), { timeout: 10000 }, () => { /* best effort */ });
  });
}

const AUTOFIX = createAutofix({ comms: commslib, runner: runnerlib, findProject });

/* A run that opted in hands its failure to the agent loop by itself. */
runnerlib.setFailureHook((run) => {
  let claude = { available: false };
  try { claude = generate.claudeAvailable(); } catch { /* unavailable */ }
  if (!claude.available) return;
  AUTOFIX.begin(run.projectId, run).catch((err) => console.error('[run] autofix:', (err && err.message) || err));
});

async function handleRun(req, res, pathname) {
  if (!isLocalRequest(req)) return sendError(res, 403, RUN_LOCAL_ONLY);

  const parts = pathname.slice('/api/run/'.length).split('/');
  const id = safeDecode(parts[0] || '');
  if (!id) return sendError(res, 400, 'bad request');
  const action = parts[1] || '';

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');

  if (!action) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return sendJSON(res, 200, { run: runnerlib.toJSON(runnerlib.get(id), { withLog: true }) });
  }
  if (action === 'plan') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    const plan = await runnerlib.preflight(runnerlib.detectPlan(project.path));
    return sendJSON(res, 200, runnerlib.planJSON(plan));
  }
  if (action === 'start') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    let body;
    try { body = await readJsonBody(req); }
    catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }
    const choices = body && typeof body.choices === 'object' && body.choices ? body.choices : {};
    const install = typeof body.install === 'string' && /^[\w.-]{1,40}$/.test(body.install) ? body.install : null;
    try {
      AUTOFIX.stop(id);
      runnerlib.setAgent(id, null);
      const run = await runnerlib.start(project, { choices, open: body.open === true, install, autoAgent: body.agent === true, autoInstall: body.autoInstall === true });
      return sendJSON(res, 202, { run: runnerlib.toJSON(run, { withLog: true }) });
    } catch (err) {
      return sendError(res, err.status || 500, err.message || 'the project could not be started');
    }
  }
  if (action === 'stop') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    AUTOFIX.stop(id);
    return sendJSON(res, 200, { run: runnerlib.toJSON(runnerlib.stop(id, 'stopped from the dashboard')) });
  }
  if (action === 'answer') {
    // The answer to "install this?" while a run is paused on it.
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    let body;
    try { body = await readJsonBody(req); }
    catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }
    try {
      const run = runnerlib.answer(id, { id: typeof body.id === 'string' ? body.id : null, answer: body.answer });
      return sendJSON(res, 200, { run: runnerlib.toJSON(run) });
    } catch (err) {
      return sendError(res, err.status || 500, err.message || 'the answer was not taken');
    }
  }
  if (action === 'input') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    let body;
    try { body = await readJsonBody(req); }
    catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }
    if (typeof body.text !== 'string') return sendError(res, 400, 'text is required');
    if (!runnerlib.sendInput(id, body.text)) return sendError(res, 409, 'nothing is running that can take typed input');
    return sendJSON(res, 200, { ok: true });
  }
  if (action === 'agent') {
    if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
    const run = runnerlib.get(id);
    if (!run || run.state !== 'failed') return sendError(res, 409, 'there is no failed run to fix');
    let claude = { available: false };
    try { claude = generate.claudeAvailable(); } catch { /* unavailable */ }
    if (!claude.available) return sendError(res, 503, 'The claude CLI is not available on this machine, so there is no agent to hand this to.');
    try {
      await AUTOFIX.begin(id, run);
      return sendJSON(res, 202, { run: runnerlib.toJSON(runnerlib.get(id)) });
    } catch (err) {
      return sendError(res, err.status || 500, err.message || 'the agent could not start');
    }
  }
  if (action === 'tail') {
    if (req.method !== 'GET') return sendError(res, 405, 'method not allowed');
    return sendJSON(res, 200, { tail: runnerlib.logTail(runnerlib.get(id), 120) });
  }
  if (action === 'stream') {
    if (req.method !== 'GET') return sendError(res, 405, 'method not allowed');
    return runStream(req, res, id);
  }
  return sendError(res, 404, 'unknown endpoint');
}

/* `hello` carries the whole run with its log, so a reconnect is never behind;
 * then `log` carries new lines in batches and `state` the run without its log. */
function runStream(req, res, projectId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  let unsubscribe = null;
  let pingTimer = null;
  const send = (event, data) => {
    if (closed) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { cleanup(); }
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) clearInterval(pingTimer);
    if (unsubscribe) { try { unsubscribe(); } catch { /* ignore */ } }
    try { res.end(); } catch { /* ignore */ }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  send('hello', { run: runnerlib.toJSON(runnerlib.get(projectId), { withLog: true }) });
  pingTimer = setInterval(() => send('ping', {}), RUN_PING_MS);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();
  unsubscribe = runnerlib.subscribe(projectId, (event, run, payload) => {
    if (event === 'log') return send('log', { runId: run.id, lines: payload });
    if (event === 'state') return send('state', { run: payload });
  });
}


/* ==================================================================
 * Shell: type a command for a project (lib/shell.js)
 *
 * Appended at the end. `route()` gained one dispatch line for `/api/shell/`.
 *
 * Every other route that executes anything runs commands Ground Control read
 * out of the project's files. This one runs what the person typed, which is
 * the whole point and also why it is guarded three ways:
 *
 *   1. Loopback callers only, like Run and Comms.
 *   2. The Host header must name this machine. A page on another site that
 *      rebinds its DNS to 127.0.0.1 still sends its own hostname, so it is
 *      refused here even though its packets arrive from loopback.
 *   3. Writes must be `application/json` and any Origin must be local. A
 *      cross-site page can only send JSON after a CORS preflight, and this
 *      server answers no preflight, so it never gets that far.
 * ================================================================== */

import * as shelllib from './lib/shell.js';

shelllib.setEnv(runnerlib.runEnv);
for (const sig of ['SIGINT', 'SIGTERM', 'exit']) {
  process.on(sig, () => { try { shelllib.stopAll(); } catch { /* ignore */ } });
}

const SHELL_LOCAL_ONLY =
  'Commands can only be typed from the machine Ground Control is running on.';
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function hostIsLocal(value) {
  if (!value) return false;
  let host = String(value).trim().toLowerCase();
  if (host.startsWith('[')) host = host.slice(0, host.indexOf(']') + 1);
  else host = host.split(':')[0];
  return LOCAL_HOSTNAMES.has(host) || host.endsWith('.localhost');
}

function originIsLocal(req) {
  const origin = req.headers.origin;
  if (!origin || origin === 'null') return !origin;
  try { return hostIsLocal(new URL(origin).host); } catch { return false; }
}

function shellGuard(req) {
  if (!isLocalRequest(req)) return SHELL_LOCAL_ONLY;
  if (!hostIsLocal(req.headers.host)) return SHELL_LOCAL_ONLY;
  if (!originIsLocal(req)) return SHELL_LOCAL_ONLY;
  if (req.method === 'POST') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) return 'send the command as JSON';
  }
  return null;
}

async function handleShell(req, res, pathname) {
  const refused = shellGuard(req);
  if (refused) return sendError(res, 403, refused);

  const parts = pathname.slice('/api/shell/'.length).split('/');
  const id = safeDecode(parts[0] || '');
  if (!id) return sendError(res, 400, 'bad request');
  const action = parts[1] || '';

  const project = await findProject(id);
  if (!project) return sendError(res, 404, 'unknown project');
  const view = () => shelllib.toJSON(shelllib.get(id), { withLog: true }) || shelllib.blank(project);

  if (!action) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendError(res, 405, 'method not allowed');
    return sendJSON(res, 200, { shell: view() });
  }
  if (action === 'stream') {
    if (req.method !== 'GET') return sendError(res, 405, 'method not allowed');
    return shellStream(req, res, id, view);
  }

  if (req.method !== 'POST') return sendError(res, 405, 'method not allowed');
  let body;
  try { body = await readJsonBody(req); }
  catch (err) { return sendError(res, err.status || 400, err.message || 'bad request'); }

  if (action === 'run') {
    if (typeof body.command !== 'string') return sendError(res, 400, 'command is required');
    try {
      shelllib.run(project, body.command);
      return sendJSON(res, 202, { shell: shelllib.toJSON(shelllib.get(id)) });
    } catch (err) {
      return sendError(res, err.status || 500, err.message || 'the command could not be run');
    }
  }
  if (action === 'input') {
    if (typeof body.text !== 'string') return sendError(res, 400, 'text is required');
    if (!shelllib.input(id, body.text)) return sendError(res, 409, 'nothing is running that can take typed input');
    return sendJSON(res, 200, { ok: true });
  }
  if (action === 'stop') {
    return sendJSON(res, 200, { shell: shelllib.toJSON(shelllib.stop(id)) });
  }
  if (action === 'clear') {
    shelllib.clearLog(id);
    return sendJSON(res, 200, { shell: view() });
  }
  if (action === 'home') {
    shelllib.resetCwd(id);
    return sendJSON(res, 200, { shell: view() });
  }
  if (action === 'popout') {
    // A real Terminal window, in the folder the command box is in when that
    // is still inside the project, otherwise the project itself.
    const s = shelllib.get(id);
    const cwd = s && s.cwd;
    const dir = cwd && editorslib.insideRoot(cwd, project.path) ? cwd : project.path;
    const r = await editorslib.openIn('terminal', dir, { root: project.path });
    if (!r.ok) return sendError(res, r.status || 502, r.error || 'Terminal could not be opened');
    return sendJSON(res, 200, { ok: true, opened: dir });
  }
  return sendError(res, 404, 'unknown endpoint');
}

/* `hello` carries everything so a reconnect is never behind; then `lines`
 * carries new output in batches and `state` the session without its log. */
function shellStream(req, res, projectId, view) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let closed = false;
  let unsubscribe = null;
  let pingTimer = null;
  const send = (event, data) => {
    if (closed) return;
    try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch { cleanup(); }
  };
  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (pingTimer) clearInterval(pingTimer);
    if (unsubscribe) { try { unsubscribe(); } catch { /* ignore */ } }
    try { res.end(); } catch { /* ignore */ }
  };
  req.on('close', cleanup);
  res.on('close', cleanup);
  res.on('error', cleanup);

  send('hello', { shell: view() });
  pingTimer = setInterval(() => send('ping', {}), RUN_PING_MS);
  if (typeof pingTimer.unref === 'function') pingTimer.unref();
  unsubscribe = shelllib.subscribe(projectId, (event, payload) => {
    if (event === 'lines') return send('lines', { lines: payload });
    if (event === 'state') return send('state', { shell: payload });
    if (event === 'cleared') return send('hello', { shell: view() });
  });
}
