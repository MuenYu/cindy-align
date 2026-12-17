'use strict';
// Align Node worker.
// - JSON-RPC over stdio with main.js (stdout carries protocol lines only; logs go to stderr).
// - A local HTTP server on 127.0.0.1 that serves each artifact's folder, injects the
//   annotation overlay into HTML pages, stores annotations and pushes live updates (SSE).
// State lives in ~/.align: state.json (port + artifact registry) and annotations/<id>.json.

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
const NOTES_DIR = path.join(STATE_DIR, 'annotations');
const PREFERRED_PORT = 47860;
const OVERLAY_FILE = path.join(__dirname, 'overlay.js');
const BASE_CSS_FILE = path.join(__dirname, 'base.css');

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

// Every change runs one at a time per key (a page id, or 'state'): read, change, write to disk,
// and only then notify anyone. So nothing is delivered that is not saved first, and two
// writes to one file never overlap.
const locks = new Map();
function locked(key, fn) {
  const run = (locks.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  locks.set(key, run);
  return run;
}

// Write to a temporary file and rename it, so a crash never leaves a half-written file.
async function writeJson(file, value) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(`${file}.tmp`, JSON.stringify(value, null, 2));
  await fsp.rename(`${file}.tmp`, file);
}

function saveState() {
  if (stateError) return Promise.reject(new Error(stateError));
  return locked('state', () => writeJson(STATE_FILE, state));
}

const notesCache = new Map();

function loadNotes(id) {
  if (notesCache.has(id)) return notesCache.get(id);
  const notes = { seqs: {}, items: [], batches: {}, ...readJson(path.join(NOTES_DIR, `${id}.json`), {}) };
  // Notes saved before 0.5.0 have one `anchor` (or null) instead of a list.
  notes.items = notes.items.map(({ anchor, ...item }) => ({ ...item, anchors: item.anchors ?? (anchor ? [anchor] : []) }));
  notesCache.set(id, notes);
  return notes;
}

async function saveNotes(id) {
  try {
    await writeJson(path.join(NOTES_DIR, `${id}.json`), loadNotes(id));
  } catch (error) {
    notesCache.delete(id); // drop the unsaved change: the next read comes from disk again
    throw error;
  }
  broadcast(id, 'state');
}

function nextId(notes, prefix) {
  notes.seqs[prefix] = (notes.seqs[prefix] ?? 0) + 1;
  return `${prefix}${notes.seqs[prefix]}`;
}

// ---------- artifacts ----------

async function resolveTarget(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) {
    throw new Error('path must be an absolute local path.');
  }
  const real = await fsp.realpath(input).catch(() => {
    throw new Error(`${input} does not exist. Write the page first, then open it.`);
  });
  const stat = await fsp.stat(real);
  if (stat.isDirectory()) {
    const index = await fsp.realpath(path.join(real, 'index.html')).catch(() => null);
    if (!index || path.dirname(index) !== real || !(await fsp.stat(index)).isFile()) {
      throw new Error(`${real} has no index.html.`);
    }
    return { root: real, file: 'index.html' };
  }
  if (!/\.html?$/i.test(real)) throw new Error('path must be an .html file or a folder with index.html.');
  return { root: path.dirname(real), file: path.basename(real) };
}

function findArtifact(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  if (state.artifacts[ref]) return state.artifacts[ref];
  let wanted = ref.replace(/\/+$/, '');
  try { wanted = fs.realpathSync(wanted); } catch { /* not on disk: compare as given */ }
  return Object.values(state.artifacts).find(a =>
    path.join(a.root, a.file) === wanted || (a.file === 'index.html' && a.root === wanted)) ?? null;
}

async function pageTitle(artifact) {
  try {
    const html = await fsp.readFile(path.join(artifact.root, artifact.file), 'utf8');
    const match = html.match(/<title[^>]*>([^<]*)<\/title>/i);
    return match?.[1].trim() || null;
  } catch {
    return null;
  }
}

// The task is part of the URL, so a tab left open in another task can tell it no longer owns the page.
const artifactUrl = (a, session) =>
  `http://127.0.0.1:${state.port}/a/${a.id}/${a.file === 'index.html' ? '' : encodeURIComponent(a.file)}?task=${encodeURIComponent(session)}`;

// What the AI may see: its own replies and messages the person actually sent, never drafts.
const visible = m => m.by === 'ai' || m.state !== 'draft';
const shownItems = id => loadNotes(id).items.filter(item => item.messages.some(visible));
const openCount = id => shownItems(id).filter(i => i.status === 'open').length;

async function openArtifact({ path: input, title, session }) {
  if (typeof session !== 'string' || !session) throw new Error('No task session.');
  const target = await resolveTarget(input);
  let artifact = findArtifact(path.join(target.root, target.file));
  if (!artifact) {
    artifact = { id: crypto.randomBytes(12).toString('hex'), ...target };
    state.artifacts[artifact.id] = artifact;
  }
  artifact.session = session;
  if (typeof title === 'string' && title.trim()) artifact.title = title.trim().slice(0, 120);
  else if (!artifact.title) artifact.title = (await pageTitle(artifact)) ?? path.basename(target.root);
  await saveState();
  await ensureServer();
  if (artifact.session !== session) throw new Error('Another task opened this page at the same moment. Try again.');
  broadcast(artifact.id, 'reload');
  return {
    id: artifact.id,
    url: artifactUrl(artifact, session),
    path: path.join(artifact.root, artifact.file),
    title: artifact.title,
    openAnnotations: openCount(artifact.id),
  };
}

// ---------- annotations ----------

function publicItems(id, { all = false } = {}) {
  return shownItems(id)
    .filter(item => all || item.status === 'open')
    .map(({ id: itemId, anchors, status, messages }) => ({
      id: itemId,
      status,
      anchors,
      messages: messages.filter(visible).map(m => ({ by: m.by, text: m.text })),
    }));
}

function replyAnnotations(artifact, replies) {
  if (!Array.isArray(replies) || replies.length === 0) throw new Error('replies must be a non-empty array.');
  return locked(artifact.id, async () => {
    const notes = loadNotes(artifact.id);
    const missing = [];
    for (const reply of replies) {
      const item = notes.items.find(i => i.id === reply?.id && i.messages.some(visible));
      if (!item) { missing.push(reply?.id); continue; }
      if (typeof reply.text === 'string' && reply.text.trim()) {
        item.messages.push({ id: nextId(notes, 'm'), by: 'ai', text: reply.text.trim() });
      }
      if (reply.resolve === true) item.status = 'resolved';
      else if (reply.resolve === false) item.status = 'open';
    }
    await saveNotes(artifact.id);
    return { updated: replies.length - missing.length, missing, openAnnotations: openCount(artifact.id) };
  });
}

function describeAnchor(anchor) {
  const parts = [];
  parts.push(anchor.aid ? `data-aid="${anchor.aid}"` : `\`${anchor.path ?? anchor.tag ?? '?'}\``);
  if (anchor.aid && anchor.sub) parts.push(`> \`${anchor.sub}\``);
  if (anchor.text) parts.push(`"${anchor.text}"`);
  return parts.join(' ');
}

function buildMessage(artifact, entries) {
  const lines = [
    `[Align] ${entries.length} new annotation${entries.length === 1 ? '' : 's'} on "${artifact.title}"`,
    `artifact: ${artifact.id}`,
    `file: ${path.join(artifact.root, artifact.file)}`,
    '',
  ];
  entries.forEach(({ item, message }, index) => {
    const isFollowUp = item.messages.indexOf(message) > 0;
    const { anchors } = item;
    const where = anchors.length === 0 ? '(whole page)'
      : anchors.length === 1 ? describeAnchor(anchors[0])
      : `${anchors.length} elements selected together:`;
    lines.push(`${index + 1}. [${item.id}${isFollowUp ? ' follow-up' : ''}] ${where}`);
    if (anchors.length > 1) for (const anchor of anchors) lines.push(`   - ${describeAnchor(anchor)}`);
    if (anchors[0]?.quote) lines.push(`   Selected text: "${anchors[0].quote}"`);
    if (isFollowUp) {
      const lastAi = [...item.messages.slice(0, item.messages.indexOf(message))].reverse().find(m => m.by === 'ai');
      if (lastAi) lines.push(`   You said: ${lastAi.text}`);
    }
    lines.push(`   Note: ${message.text.replace(/\n/g, '\n   ')}`);
  });
  lines.push('', 'Edit the page file to address these (the page reloads by itself), then reply to each with align_annotations reply. If something is unclear, ask in the reply instead of guessing.');
  return lines.join('\n');
}

// Batches are saved with their exact text, key and task before main.js gets them. A batch left
// pending by a previous run (worker stopped, or the result never came back) is sent once more at
// startup with the same key and text; Cindy accepts a repeated key only once, so this cannot
// duplicate. A batch from before batches kept their text cannot be resent safely: mark it
// uncertain so the person checks the task.
function resendPending(artifact) {
  return locked(artifact.id, async () => {
      const notes = loadNotes(artifact.id);
      const resend = [];
      for (const [requestKey, batch] of Object.entries(notes.batches)) {
        if (batch.result) continue;
        if (batch.text) {
          batch.retried = true;
          resend.push({ requestKey, session: batch.session, text: batch.text });
        } else {
          settle(notes, batch, 'uncertain', 'OLD_PENDING');
        }
      }
      if (!Object.keys(notes.batches).length) return;
      await saveNotes(artifact.id);
      for (const params of resend) notify('align/send', params);
  });
}

function settle(notes, batch, next, result) {
  for (const item of notes.items) {
    for (const m of item.messages) if (batch.messages.includes(m.id)) m.state = next;
  }
  batch.result = result;
  delete batch.text; // settled: the text is no longer needed
}

async function sendBatch(artifact) {
  const notes = loadNotes(artifact.id);
  const entries = [];
  for (const item of notes.items) {
    for (const message of item.messages) {
      if (message.by === 'human' && message.state === 'draft') entries.push({ item, message });
    }
  }
  if (entries.length === 0) return { sent: 0 };
  const text = buildMessage(artifact, entries);
  if (text.length > 60000) throw new Error('This batch is too long. Remove a few notes and send again.');
  const requestKey = `align-${artifact.id}-${nextId(notes, 'b')}`;
  for (const { item, message } of entries) {
    message.state = 'pending';
    item.status = 'open'; // a follow-up reopens a thread the AI already resolved
  }
  const session = artifact.session;
  notes.batches[requestKey] = { messages: entries.map(e => e.message.id), session, text };
  await saveNotes(artifact.id);
  notify('align/send', { requestKey, session, text });
  return { sent: entries.length, requestKey };
}

function markDelivered({ requestKey, ok, errorCode, message }) {
  const id = /^align-([0-9a-f]+)-b\d+$/.exec(requestKey ?? '')?.[1];
  if (!id || !state.artifacts[id]) return { ok: false };
  return locked(id, async () => {
    const notes = loadNotes(id);
    const batch = notes.batches[requestKey];
    if (!batch || batch.result) return { ok: true }; // the first result wins
    // Back to draft (to be sent later under a new key) only when Cindy clearly refused the first
    // attempt. After a resend, or when the outcome is unknown, it may already be in the task.
    const refused = !ok && !batch.retried && errorCode !== 'DELIVERY_UNCERTAIN' && errorCode !== 'REQUEST_KEY_CONFLICT';
    const next = ok ? 'sent' : refused ? 'draft' : 'uncertain';
    settle(notes, batch, next, ok ? 'accepted' : errorCode ?? 'SEND_FAILED');
    notes.lastError = ok ? null : `${errorCode ?? 'SEND_FAILED'}: ${message ?? 'send failed'}`;
    await saveNotes(id);
    return { ok: true };
  });
}

// ---------- HTTP ----------

const clients = new Map(); // artifact id -> Set<res>
const watchers = new Map(); // artifact id -> { watcher, timer }

function broadcast(id, event) {
  for (const res of clients.get(id) ?? []) res.write(`event: ${event}\ndata: {}\n\n`);
}

function watch(artifact) {
  if (watchers.has(artifact.id)) return;
  try {
    const entry = { timer: null };
    entry.watcher = fs.watch(artifact.root, { recursive: true }, (_type, name) => {
      if (name && name.split(path.sep).some(part => part.startsWith('.'))) return;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => broadcast(artifact.id, 'reload'), 200);
    });
    entry.watcher.on('error', () => unwatch(artifact.id));
    watchers.set(artifact.id, entry);
  } catch (error) {
    log('watch failed', artifact.root, error.message);
  }
}

function unwatch(id) {
  const entry = watchers.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.watcher.close();
  watchers.delete(id);
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
};

function send(res, status, body, type = 'application/json') {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Body too large.');
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

// base.css goes first in <head> so its cascade layer is declared before any layer the
// page declares, which keeps it the lowest-priority layer. It also gives the page an opaque
// background: the sidebar browser's default background is transparent.
function injectOverlay(html, artifact) {
  const head = /<head\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const headAt = head ? head.index + head[0].length : 0;
  const style = `<link rel="stylesheet" href="/a/${artifact.id}/__align/base.css" data-align-base>`;
  html = html.slice(0, headAt) + style + html.slice(headAt);
  const tag = `<script src="/a/${artifact.id}/__align/overlay.js" data-align="${artifact.id}" defer></script>`;
  const at = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  return at >= 0 ? html.slice(0, at) + tag + html.slice(at) : html + tag;
}

const cleanText = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const MAX_NOTE = 8000;
const MAX_ANCHORS = 50; // same limit as the overlay
const noteText = value => (typeof value === 'string' ? value.trim() : '');

function cleanAnchor(anchor) {
  if (!anchor || typeof anchor !== 'object') return null;
  const out = {};
  for (const [key, max] of [['aid', 120], ['sub', 300], ['path', 600], ['tag', 40], ['text', 160], ['quote', 1000]]) {
    const value = cleanText(anchor[key], max);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

async function handleApi(req, res, artifact, rest) {
  const notes = loadNotes(artifact.id);
  const method = req.method;
  if (rest === 'events' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 1000\n\n');
    if (!clients.has(artifact.id)) clients.set(artifact.id, new Set());
    clients.get(artifact.id).add(res);
    watch(artifact);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => {
      clearInterval(ping);
      const set = clients.get(artifact.id);
      set?.delete(res);
      if (!set?.size) unwatch(artifact.id);
    });
    return;
  }
  if (rest === 'state' && method === 'GET') {
    return send(res, 200, { title: artifact.title, items: notes.items, lastError: notes.lastError ?? null });
  }
  if (method === 'GET') return send(res, 404, { error: 'not found' });

  if (req.headers.origin !== `http://127.0.0.1:${state.port}`) return send(res, 403, { error: 'origin' });
  // Only a tab opened for the task that owns the page may change it. Older tabs, and pages
  // reached by a link that dropped ?task=, are read-only.
  if (req.headers['x-align-task'] !== artifact.session) {
    return send(res, 409, { error: 'This tab is read-only: the page belongs to another task, or was not opened by Align. Ask the AI to open it again with align_open.' });
  }
  const body = await readBody(req);
  return locked(artifact.id, () => mutate(res, artifact, rest, method, body));
}

async function mutate(res, artifact, rest, method, body) {
  const notes = loadNotes(artifact.id);

  if (rest === 'annotations' && method === 'POST') {
    const text = noteText(body.text);
    if (!text) return send(res, 400, { error: 'The note is empty.' });
    if (text.length > MAX_NOTE) return send(res, 400, { error: `The note is too long (over ${MAX_NOTE} characters).` });
    // A tab still running the overlay from before 0.5.0 sends a single `anchor`.
    const given = Array.isArray(body.anchors) ? body.anchors : [body.anchor];
    if (given.length > MAX_ANCHORS) return send(res, 400, { error: `Too many elements (over ${MAX_ANCHORS}).` });
    const item = {
      id: nextId(notes, 'n'), anchors: given.map(cleanAnchor).filter(Boolean), status: 'open',
      messages: [{ id: nextId(notes, 'm'), by: 'human', text, state: 'draft' }],
    };
    notes.items.push(item);
    await saveNotes(artifact.id);
    return send(res, 200, item);
  }
  if (rest === 'send' && method === 'POST') {
    return send(res, 200, await sendBatch(artifact));
  }
  const match = /^annotations\/(n\d+)(?:\/messages(?:\/(m\d+))?)?$/.exec(rest);
  const item = match && notes.items.find(i => i.id === match[1]);
  if (!item) return send(res, 404, { error: 'not found' });
  const isMessages = rest.includes('/messages');

  if (isMessages && !match[2] && method === 'POST') {
    const text = noteText(body.text);
    if (!text) return send(res, 400, { error: 'The reply is empty.' });
    if (text.length > MAX_NOTE) return send(res, 400, { error: `The reply is too long (over ${MAX_NOTE} characters).` });
    item.messages.push({ id: nextId(notes, 'm'), by: 'human', text, state: 'draft' });
    item.status = 'open';
  } else if (isMessages && match[2] && method === 'DELETE') {
    const index = item.messages.findIndex(m => m.id === match[2] && m.by === 'human' && m.state === 'draft');
    if (index < 0) return send(res, 409, { error: 'Only unsent drafts can be withdrawn.' });
    item.messages.splice(index, 1);
    if (item.messages.length === 0) notes.items.splice(notes.items.indexOf(item), 1);
  } else if (!isMessages && method === 'PATCH') {
    if (body.status !== 'open' && body.status !== 'resolved') return send(res, 400, { error: 'status' });
    item.status = body.status;
  } else if (!isMessages && method === 'DELETE') {
    if (item.messages.some(m => m.by === 'ai' || m.state !== 'draft')) return send(res, 409, { error: 'A sent note cannot be deleted; resolve it instead.' });
    notes.items.splice(notes.items.indexOf(item), 1);
  } else {
    return send(res, 405, { error: 'method' });
  }
  await saveNotes(artifact.id);
  return send(res, 200, { ok: true });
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
  if (rel === '__align/base.css') {
    return send(res, 200, await fsp.readFile(BASE_CSS_FILE), MIME['.css']);
  }
  if (rel === '__align/overlay.js') {
    return send(res, 200, await fsp.readFile(OVERLAY_FILE), MIME['.js']);
  }
  if (rel.startsWith('__align/')) return handleApi(req, res, artifact, rel.slice('__align/'.length));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method', 'text/plain');

  if (rel === '' || rel.endsWith('/')) rel += rel === '' ? artifact.file : 'index.html';
  const file = path.resolve(artifact.root, rel);
  const real = await fsp.realpath(file).catch(() => null);
  if (!real || (real !== artifact.root && !real.startsWith(artifact.root + path.sep))) {
    return send(res, 404, 'not found', 'text/plain');
  }
  const stat = await fsp.stat(real);
  if (!stat.isFile()) return send(res, 404, 'not found', 'text/plain');
  const ext = path.extname(real).toLowerCase();
  if (ext === '.html' || ext === '.htm') {
    return send(res, 200, injectOverlay(await fsp.readFile(real, 'utf8'), artifact), MIME['.html']);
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
  if (state.port !== port) {
    state.port = port;
    await saveState();
  }
  log('listening on', port);
}

// ---------- JSON-RPC ----------

function write(message) {
  let line = JSON.stringify(message);
  if (Buffer.byteLength(line) > 900 * 1024) {
    line = JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Result too large. Read without all: true.' } });
  }
  process.stdout.write(line + '\n');
}

function notify(method, params) {
  write({ jsonrpc: '2.0', method, params });
}

function requireArtifact(ref, session) {
  if (stateError) throw new Error(stateError);
  const artifact = findArtifact(ref);
  if (!artifact) throw new Error(`Unknown artifact ${ref}. Use the id from align_open or the page path.`);
  if (artifact.session !== session) {
    throw new Error('This page is open in another task. Call align_open on it to move it to this task first.');
  }
  return artifact;
}

const methods = {
  open: openArtifact,
  async 'annotations/read'({ artifact: ref, all, session }) {
    const artifact = requireArtifact(ref, session);
    return {
      id: artifact.id,
      path: path.join(artifact.root, artifact.file),
      title: artifact.title,
      annotations: publicItems(artifact.id, { all: all === true }),
    };
  },
  async 'annotations/reply'({ artifact: ref, replies, session }) {
    return replyAnnotations(requireArtifact(ref, session), replies);
  },
  delivered: markDelivered,
};

loadState();
// Resident worker: bring the server up right away so open tabs reconnect after a restart, and
// retry batches left pending by the previous run once main.js is listening.
if (Object.keys(state.artifacts).length) {
  ensureServer().catch(error => log('server start failed', error.message));
  setTimeout(() => {
    for (const artifact of Object.values(state.artifacts)) {
      resendPending(artifact).catch(error => log('resend failed', artifact.id, error.message));
    }
  }, 3000);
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
