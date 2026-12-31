'use strict';
// Align Node worker.
// - JSON-RPC over stdio with main.js (stdout carries protocol lines only; logs go to stderr).
// - A local HTTP server on 127.0.0.1 that serves each artifact's folder, injects the overlay
//   into HTML pages and tells open pages to reload (SSE).
// State lives in ~/.align/state.json (port + artifact registry).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const readline = require('node:readline');
const { pipeline } = require('node:stream');

const STATE_DIR = path.join(os.homedir(), '.align');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const PREFERRED_PORT = 47860;
const WAITING_FILE = path.join(__dirname, 'waiting.html'); // shown until the AI has written the page
const GUIDE_FILE = path.join(__dirname, 'guide.md'); // how to write a page, returned by align_open
const PAGES_DIR = path.join(STATE_DIR, 'artifacts');

const log = (...args) => process.stderr.write(`[align] ${args.join(' ')}\n`);

// ---------- persistence ----------

let state = { port: null, artifacts: {} };
let stateError = null; // set when state.json exists but cannot be read: never overwrite it

// Missing file -> fallback. Any other error (bad JSON, permissions) is reported, not ignored,
// so a damaged file is never silently replaced by an empty one.
function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`${file} is unreadable (${error.message}). Fix or remove it.`);
  }
}

function loadState() {
  try {
    const saved = readJson(STATE_FILE, {});
    state = { port: saved.port ?? null, artifacts: saved.artifacts ?? {} };
  } catch (error) {
    stateError = error.message;
    log(stateError);
  }
}

// The file is a few KB, so it is read and written synchronously. Each change works on its own copy
// and replaces the shared one only after the write succeeded, with no `await` in between: two
// changes cannot interleave. Callers do all their async work before the change.

// Write to a temporary file and rename it, so a crash never leaves a half-written file.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

function updateState(change) {
  if (stateError) throw new Error(stateError);
  const next = structuredClone(state);
  const result = change(next);
  writeJson(STATE_FILE, next);
  state = next;
  return result;
}

// ---------- artifacts ----------

// A new page is opened before it is written, so the file may not exist yet. Its folder is created,
// for the watcher, but not the file: some agents refuse to write over a file they have not read.
async function resolveTarget(input, session) {
  if (typeof input !== 'string' || !input) throw new Error('path is required.');
  const wanted = path.isAbsolute(input) ? input : folderFor(input, session);
  const real = await fsp.realpath(wanted).catch(() => wanted);
  const isFile = await fsp.stat(real).then(stat => stat.isFile(), () => /\.html?$/i.test(real));
  if (isFile && !/\.html?$/i.test(real)) throw new Error('path must be an .html file or a folder.');
  const folder = isFile ? path.dirname(real) : real;
  await fsp.mkdir(folder, { recursive: true });
  return { root: await fsp.realpath(folder), file: isFile ? path.basename(real) : 'index.html' };
}

// A short name means a page of this task. If another task already used the name, add a number
// instead of taking over or overwriting that task's page.
function folderFor(name, session) {
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(name)) {
    throw new Error('path must be a short name such as auth-flow, or an absolute path.');
  }
  for (let n = 1; ; n++) {
    const folder = path.join(PAGES_DIR, n === 1 ? name : `${name}-${n}`);
    if (!fs.existsSync(folder) || findArtifact(folder)?.session === session) return folder;
  }
}

// null while the page has not been written.
function readPage({ root, file }) {
  try {
    return fs.readFileSync(path.join(root, file), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

// ---------- blocks ----------

// The AI changes a page block by block: it sends only the new HTML of each block, keyed by its
// data-aid, instead of rewriting the file or quoting the old text. The pages are written by the AI
// and well-formed, so tags are matched by hand; anything unexpected is refused, never guessed.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const ATTRS = String.raw`(?:[^>"']|"[^"]*"|'[^']*')*`;
const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const aidsIn = html => [...html.matchAll(/\sdata-aid\s*=\s*(["'])(.*?)\1/g)].map(m => m[2]);
// Comments and the text of scripts and styles blanked out, at the same positions, so tags in them are not seen.
const blank = html => html.replace(/<!--[\s\S]*?-->|(<(script|style|textarea|title)\b[^>]*>)([\s\S]*?)(?=<\/\2\s*>)/gi,
  (m, open, _tag, text) => (open ? open + ' '.repeat(text.length) : ' '.repeat(m.length)));

// Where the element with this data-aid starts and ends in the page.
function findBlock(page, aid) {
  const html = blank(page);
  const opens = [...html.matchAll(new RegExp(`<([a-zA-Z][\\w:-]*)\\s${ATTRS}?\\bdata-aid\\s*=\\s*(["'])${escapeRe(aid)}\\2${ATTRS}>`, 'g'))];
  if (opens.length !== 1) throw new Error(`data-aid="${aid}": ${opens.length ? 'used more than once' : 'not found'}. Edit the file instead.`);
  const [open, name] = opens[0];
  const tag = name.toLowerCase();
  const start = opens[0].index;
  if (VOID.has(tag) || open.endsWith('/>')) return { start, end: start + open.length };
  // Every tag inside must be closed, so an element whose end tag was left out is not mistaken
  // for a longer one.
  const depth = new Map([[tag, 1]]);
  const tags = new RegExp(`<(/?)([a-zA-Z][\\w:-]*)${ATTRS}>`, 'g');
  tags.lastIndex = start + open.length;
  for (let m; (m = tags.exec(html));) {
    const t = m[2].toLowerCase();
    if (!m[1]) {
      if (!VOID.has(t) && !m[0].endsWith('/>')) depth.set(t, (depth.get(t) ?? 0) + 1);
      continue;
    }
    depth.set(t, (depth.get(t) ?? 0) - 1);
    if (depth.get(t) < 0) break;
    if (t === tag && depth.get(t) === 0) {
      if ([...depth.values()].some(d => d !== 0)) break;
      return { start, end: m.index + m[0].length };
    }
  }
  throw new Error(`data-aid="${aid}": could not find where it ends (a tag inside is not closed). Edit the file instead.`);
}

// The last block changes of each page: artifact id -> { html, aids }. They are marked while the file
// still holds that `html`, so a later edit of the file clears them. Not kept across restarts.
const lastChanges = new Map();

// Replace each block, all or nothing.
function replaceBlocks(artifact, blocks) {
  if (!blocks || typeof blocks !== 'object' || Array.isArray(blocks) || !Object.keys(blocks).length) {
    throw new Error('blocks must be an object with at least one block.');
  }
  const html = readPage(artifact);
  if (html === null) throw new Error('The page has not been written yet.');
  let next = html;
  const changed = [];
  for (const [aid, value] of Object.entries(blocks)) {
    if (typeof value !== 'string') throw new Error(`blocks.${aid} must be a string.`);
    const block = value.trim();
    if (block && !aidsIn(block).includes(aid)) {
      throw new Error(`blocks.${aid}: keep data-aid="${aid}" on the new HTML, or pass "" to remove the block.`);
    }
    const { start, end } = findBlock(next, aid);
    next = next.slice(0, start) + block + next.slice(end);
    changed.push(...aidsIn(block));
  }
  // The temporary name starts with a dot, so the folder watcher reloads the page only once.
  const file = path.join(artifact.root, artifact.file);
  const tmp = path.join(artifact.root, `.${artifact.file}.align-tmp`);
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, file);
  lastChanges.set(artifact.id, { html: next, aids: changed });
  return { changedBlocks: changed.length };
}

// `ref` is an artifact id, the page's path, or its URL as Cindy reports it with a comment.
function findArtifact(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  const id = /^http:\/\/127\.0\.0\.1:\d+\/a\/([0-9a-f]{24})\b/.exec(ref)?.[1] ?? ref;
  if (state.artifacts[id]) return state.artifacts[id];
  let wanted = ref.replace(/\/+$/, '');
  try { wanted = fs.realpathSync(wanted); } catch { /* not on disk: compare as given */ }
  return Object.values(state.artifacts).find(a =>
    path.join(a.root, a.file) === wanted || (a.file === 'index.html' && a.root === wanted)) ?? null;
}

const artifactUrl = a =>
  `http://127.0.0.1:${state.port}/a/${a.id}/${a.file === 'index.html' ? '' : encodeURIComponent(a.file)}`;

async function openArtifact({ path: input, session }) {
  if (typeof session !== 'string' || !session) throw new Error('No task session.');
  if (stateError) throw new Error(stateError);
  const target = await resolveTarget(input, session);
  const html = readPage(target);
  const guide = () => fs.readFileSync(GUIDE_FILE, 'utf8');
  // Without any data-aid, no block can be named in a comment or changed on its own.
  if (html !== null && !html.includes('data-aid')) {
    throw new Error(`Not opened: the page has no data-aid. Add them as described below, then open it again.\n\n${guide()}`);
  }
  // The guide is sent once per task: for a page still to be written, or one this task takes over.
  const needsGuide = html === null || findArtifact(path.join(target.root, target.file))?.session !== session;
  await ensureServer();
  const artifact = updateState(next => {
    const id = findArtifact(path.join(target.root, target.file))?.id ?? crypto.randomBytes(12).toString('hex');
    const entry = next.artifacts[id] ??= { id, ...target };
    entry.session = session;
    return entry;
  });
  broadcast(artifact.id, 'reload');
  return {
    id: artifact.id,
    file: path.join(artifact.root, artifact.file),
    url: artifactUrl(artifact),
    ...(needsGuide ? { guide: guide() } : {}),
  };
}

// ---------- HTTP ----------

// Pages open in a browser: artifact id -> { clients: Set<res>, watcher, timer }. An entry exists
// while at least one tab is connected.
const viewers = new Map();

function broadcast(id, event) {
  for (const res of viewers.get(id)?.clients ?? []) res.write(`event: ${event}\ndata: {}\n\n`);
}

function connectViewer(artifact, res) {
  const { id, root } = artifact;
  if (!viewers.has(id)) viewers.set(id, { clients: new Set(), watcher: null, timer: null });
  const viewer = viewers.get(id);
  viewer.clients.add(res);
  viewer.watcher ??= watchFolder(root, viewer, () => broadcast(id, 'reload'));
  res.on('close', () => {
    viewer.clients.delete(res);
    if (viewer.clients.size) return;
    clearTimeout(viewer.timer);
    viewer.watcher?.close();
    viewers.delete(id);
  });
}

// Without a watcher the page still works, it just does not reload by itself; the next tab to
// connect tries again.
function watchFolder(root, viewer, changed) {
  try {
    const watcher = fs.watch(root, { recursive: true }, (_type, name) => {
      if (name && name.split(path.sep).some(part => part.startsWith('.'))) return;
      clearTimeout(viewer.timer);
      viewer.timer = setTimeout(changed, 200);
    });
    watcher.on('error', () => { watcher.close(); viewer.watcher = null; });
    return watcher;
  } catch (error) {
    log('watch failed', root, error.message);
    return null;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};

// The plugin's own files, served to every page.
const ASSETS = {
  '__align/base.css': [path.join(__dirname, 'base.css'), MIME['.css']],
  '__align/overlay.js': [path.join(__dirname, 'overlay.js'), MIME['.js']],
};

function send(res, status, body, type = 'application/json') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

// base.css goes first in <head> so its cascade layer is declared before any layer the
// page declares, which keeps it the lowest-priority layer. It also gives the page an opaque
// background: the sidebar browser's default background is transparent.
function injectOverlay(page, artifact, isPage) {
  let html = page;
  const head = /<head\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const headAt = head ? head.index + head[0].length : 0;
  // Without a viewport the phone lays the page out about 980 px wide. The page's own, further down, wins.
  const style = '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    `<link rel="stylesheet" href="/a/${artifact.id}/__align/base.css" data-align-base>`;
  html = html.slice(0, headAt) + style + html.slice(headAt);
  const last = lastChanges.get(artifact.id);
  const changed = JSON.stringify(isPage && last?.html === page ? last.aids : []).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  const tag = `<script src="/a/${artifact.id}/__align/overlay.js" data-align="${artifact.id}" data-port="${state.port}" data-changed="${changed}" defer></script>`;
  const at = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  return at >= 0 ? html.slice(0, at) + tag + html.slice(at) : html + tag;
}

function streamEvents(res, artifact) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
  res.write('retry: 1000\n\n');
  connectViewer(artifact, res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  res.on('close', () => clearInterval(ping));
}

async function handle(req, res) {
  if (req.headers.host !== `127.0.0.1:${state.port}`) return send(res, 403, 'forbidden', 'text/plain');
  const url = new URL(req.url, `http://127.0.0.1:${state.port}`);
  const match = /^\/a\/([0-9a-f]{24})(\/.*)?$/.exec(url.pathname);
  const artifact = match && state.artifacts[match[1]];
  if (!artifact) return send(res, 404, 'Align: unknown page. Ask the AI to open it again.', 'text/plain; charset=utf-8');
  if (!match[2]) {
    res.writeHead(302, { Location: `/a/${artifact.id}/` });
    return res.end();
  }
  let rel;
  try {
    rel = decodeURIComponent(match[2].slice(1));
  } catch {
    return send(res, 400, 'bad path', 'text/plain');
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method', 'text/plain');
  if (ASSETS[rel]) return send(res, 200, await fsp.readFile(ASSETS[rel][0]), ASSETS[rel][1]);
  if (rel === '__align/events') return streamEvents(res, artifact);

  if (rel === '' || rel.endsWith('/')) rel += rel === '' ? artifact.file : 'index.html';
  const file = path.resolve(artifact.root, rel);
  const real = await fsp.realpath(file).catch(() => null);
  if (!real && rel === artifact.file) {
    return send(res, 200, (await fsp.readFile(WAITING_FILE, 'utf8')).replace('{{port}}', state.port), MIME['.html']);
  }
  if (!real || (real !== artifact.root && !real.startsWith(artifact.root + path.sep))) {
    return send(res, 404, 'not found', 'text/plain');
  }
  const stat = await fsp.stat(real);
  if (!stat.isFile()) return send(res, 404, 'not found', 'text/plain');
  const ext = path.extname(real).toLowerCase();
  if (ext === '.html' || ext === '.htm') {
    return send(res, 200, injectOverlay(await fsp.readFile(real, 'utf8'), artifact, rel === artifact.file), MIME['.html']);
  }
  res.writeHead(200, { 'Content-Type': MIME[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': stat.size });
  if (req.method === 'HEAD') return res.end();
  pipeline(fs.createReadStream(real), res, error => { if (error) log('stream failed', rel, error.message); });
}

function listen(port) {
  return new Promise((resolve, reject) => {
    const candidate = http.createServer((req, res) => {
      handle(req, res).catch(error => {
        log('request failed', req.url, error.stack ?? error.message);
        if (!res.headersSent) send(res, 500, { error: error.message });
        else res.end();
      });
    });
    candidate.once('error', reject);
    candidate.listen(port, '127.0.0.1', () => resolve(candidate));
  });
}

// Start once; a failed start is retried on the next call.
let serverReady = null;
function ensureServer() {
  serverReady ??= startServer().catch(error => { serverReady = null; throw error; });
  return serverReady;
}

async function startServer() {
  // Keep the same port across restarts so tabs left open in the sidebar keep working.
  let server;
  for (const port of [state.port, PREFERRED_PORT, 0]) {
    if (port == null) continue;
    try {
      server = await listen(port);
      break;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  const port = server.address().port;
  if (state.port !== port) updateState(next => { next.port = port; });
  log('listening on', port);
}

// ---------- JSON-RPC ----------

function write(message) {
  let line = JSON.stringify(message);
  if (Buffer.byteLength(line) > 900 * 1024) {
    line = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Result too large.' } });
  }
  process.stdout.write(line + '\n');
}

function requireArtifact(ref, session) {
  if (stateError) throw new Error(stateError);
  const artifact = findArtifact(ref);
  if (!artifact) throw new Error(`Unknown artifact ${ref}. Use the id from align_open, or the page's URL or path.`);
  if (artifact.session !== session) {
    throw new Error('This page is open in another task. Call align_open on it to move it to this task first.');
  }
  return artifact;
}

const methods = {
  open: openArtifact,
  async url({ id }) {
    const artifact = state.artifacts[id];
    if (!artifact) throw new Error('Unknown page. Ask the AI to open it again.');
    await ensureServer();
    return { url: artifactUrl(artifact) };
  },
  async edit({ artifact, blocks, session }) {
    return replaceBlocks(requireArtifact(artifact, session), blocks);
  },
};

loadState();
// Resident worker: bring the server up right away so open tabs reconnect after a restart.
if (Object.keys(state.artifacts).length) {
  ensureServer().catch(error => log('server start failed', error.message));
}

readline.createInterface({ input: process.stdin }).on('line', async line => {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (request.id === undefined || request.id === null) return;
  const handler = methods[request.method];
  if (!handler) {
    write({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } });
    return;
  }
  try {
    write({ jsonrpc: '2.0', id: request.id, result: await handler(request.params ?? {}) });
  } catch (error) {
    write({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error.message } });
  }
});
