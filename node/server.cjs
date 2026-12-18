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

// Files here are a few KB, so they are read and written synchronously. Each change works on its
// own copy and replaces the shared or saved one only after the write succeeded, with no `await`
// in between: two changes cannot interleave, and nothing unsaved is ever visible or delivered.
// Callers do all their async work (reading the request, checking files) before the change.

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

const notesFile = id => path.join(NOTES_DIR, `${id}.json`);

const loadNotes = id => ({ seqs: {}, items: [], batches: {}, ...readJson(notesFile(id), {}) });

function updateNotes(id, change) {
  const notes = loadNotes(id);
  const result = change(notes);
  writeJson(notesFile(id), notes);
  broadcast(id, 'state');
  return result;
}

function nextId(notes, prefix) {
  notes.seqs[prefix] = (notes.seqs[prefix] ?? 0) + 1;
  return `${prefix}${notes.seqs[prefix]}`;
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

// Replace each block, all or nothing. Returns the data-aids the person should see as changed.
function replaceBlocks(artifact, blocks) {
  const html = readPage(artifact);
  if (html === null) throw new Error('The page has not been written yet.');
  let next = html;
  const changed = [];
  for (const [aid, value] of Object.entries(blocks)) {
    if (typeof value !== 'string') throw new Error(`blocks.${aid} must be a string.`);
    const block = value.trim();
    if (block && !aidsIn(block).includes(aid)) {
      throw new Error(`blocks.${aid}: keep data-aid="${aid}" on the new HTML so notes stay attached, or pass "" to remove the block.`);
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
  return changed;
}

function findArtifact(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  if (state.artifacts[ref]) return state.artifacts[ref];
  let wanted = ref.replace(/\/+$/, '');
  try { wanted = fs.realpathSync(wanted); } catch { /* not on disk: compare as given */ }
  return Object.values(state.artifacts).find(a =>
    path.join(a.root, a.file) === wanted || (a.file === 'index.html' && a.root === wanted)) ?? null;
}

// The task is part of the URL, so a tab left open in another task can tell it no longer owns the page.
const artifactUrl = (a, session) =>
  `http://127.0.0.1:${state.port}/a/${a.id}/${a.file === 'index.html' ? '' : encodeURIComponent(a.file)}?task=${encodeURIComponent(session)}`;

// What the AI may see: its own replies and messages the person actually sent, never drafts.
const visible = m => m.by === 'ai' || m.state !== 'draft';
const shownItems = notes => notes.items.filter(item => item.messages.some(visible));
const openCount = notes => shownItems(notes).filter(i => i.status === 'open').length;

async function openArtifact({ path: input, session }) {
  if (typeof session !== 'string' || !session) throw new Error('No task session.');
  if (stateError) throw new Error(stateError);
  const target = await resolveTarget(input, session);
  const html = readPage(target);
  const guide = () => fs.readFileSync(GUIDE_FILE, 'utf8');
  // Without any data-aid, notes would only have positions to go by and come loose on the next edit.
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
    url: artifactUrl(artifact, session),
    ...(html === null ? {} : { openAnnotations: openCount(loadNotes(artifact.id)) }),
    ...(needsGuide ? { guide: guide() } : {}),
  };
}

// ---------- annotations ----------

function publicItems(id, { all = false } = {}) {
  return shownItems(loadNotes(id))
    .filter(item => all || item.status === 'open')
    .map(({ id: itemId, anchors, status, messages }) => ({
      id: itemId,
      ...(all ? { status } : {}),
      on: anchors.length ? anchors.map(describeAnchor) : '(whole page)',
      ...(anchors[0]?.quote ? { quote: anchors[0].quote } : {}),
      messages: messages.filter(visible).map(m => ({ by: m.by, text: m.text })),
    }));
}

function replyAnnotations(artifact, replies = [], blocks = {}) {
  if (!Array.isArray(replies)) throw new Error('replies must be an array.');
  if (!blocks || typeof blocks !== 'object' || Array.isArray(blocks)) throw new Error('blocks must be an object.');
  if (!replies.length && !Object.keys(blocks).length) throw new Error('Pass replies, blocks, or both.');
  const changed = Object.keys(blocks).length ? replaceBlocks(artifact, blocks) : [];
  return updateNotes(artifact.id, notes => {
    // Blocks stay marked as changed until the AI changes blocks again after the next send.
    if (changed.length) {
      const round = notes.seqs.b ?? 0;
      if (notes.changed?.round !== round) notes.changed = { round, aids: [] };
      notes.changed.aids = [...new Set([...notes.changed.aids, ...changed])];
    }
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
    return {
      updated: replies.length - missing.length, missing, openAnnotations: openCount(notes),
      ...(changed.length ? { changedBlocks: changed.length } : {}),
    };
  });
}

const describeAnchor = ({ aid }) => (aid ? `data-aid="${aid}"` : '(text outside any block)');

function buildMessage(artifact, entries) {
  const html = readPage(artifact) ?? '';
  const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1].trim() || path.basename(artifact.root);
  const lines = [
    `[Align] ${entries.length} new annotation${entries.length === 1 ? '' : 's'} on "${title}"`,
    `artifact: ${artifact.id}`,
    `file: ${path.join(artifact.root, artifact.file)}`,
    '',
  ];
  entries.forEach(({ item, message }, index) => {
    const isFollowUp = item.messages.indexOf(message) > 0;
    const { anchors } = item;
    const where = anchors.length === 0 ? '(whole page)'
      : anchors.length === 1 ? describeAnchor(anchors[0])
      : `${anchors.length} blocks, as a group:`;
    lines.push(`${index + 1}. [${item.id}${isFollowUp ? ' follow-up' : ''}] ${where}`);
    if (anchors.length > 1) for (const anchor of anchors) lines.push(`   - ${describeAnchor(anchor)}`);
    if (anchors[0]?.quote) lines.push(`   Selected text: "${anchors[0].quote}"`);
    if (isFollowUp) {
      const lastAi = [...item.messages.slice(0, item.messages.indexOf(message))].reverse().find(m => m.by === 'ai');
      if (lastAi) lines.push(`   You said: ${lastAi.text}`);
    }
    lines.push(`   Note: ${message.text.replace(/\n/g, '\n   ')}`);
  });
  lines.push('', 'Reply to each id with align_annotations, passing the changed blocks in `blocks`. If something is unclear, ask there instead of guessing.');
  // A new page is opened before it is written, so this is the first chance to notice.
  if (!html.includes('data-aid')) lines.push('The page has no data-aid yet: add one to every block worth commenting on, or notes come loose when you edit.');
  return lines.join('\n');
}

// `batches` holds only the sends whose outcome is not known yet, each saved with its exact text,
// key and task before main.js gets it. A batch is removed once its outcome is recorded.
function sendDrafts(artifact) {
  const { session } = artifact;
  const batch = updateNotes(artifact.id, notes => {
    const entries = notes.items.flatMap(item => item.messages
      .filter(m => m.by === 'human' && m.state === 'draft')
      .map(message => ({ item, message })));
    if (entries.length === 0) return null;
    const text = buildMessage(artifact, entries);
    if (text.length > 60000) fail(400, 'This batch is too long. Remove a few notes and send again.');
    for (const { item, message } of entries) {
      message.state = 'pending';
      item.status = 'open'; // a follow-up reopens a thread the AI already resolved
    }
    const requestKey = `align-${artifact.id}-${nextId(notes, 'b')}`;
    notes.batches[requestKey] = { messages: entries.map(e => e.message.id), session, text };
    return { requestKey, text, sent: entries.length };
  });
  if (!batch) return { sent: 0 };
  notify('align/send', { requestKey: batch.requestKey, session, text: batch.text });
  return { sent: batch.sent };
}

// Batches the previous run left without an outcome (the worker stopped, or the result never came
// back). Listed at startup, so a batch sent by this run is never mistaken for one of them.
function leftoverBatches() {
  return Object.keys(state.artifacts).flatMap(id => {
    try {
      return Object.keys(loadNotes(id).batches).map(requestKey => ({ id, requestKey }));
    } catch (error) {
      log('cannot read notes', id, error.message);
      return [];
    }
  });
}

// Send a leftover batch once more with the same key, task and text. Cindy accepts a repeated key
// only once, so this cannot duplicate it.
function resend({ id, requestKey }) {
  if (!loadNotes(id).batches[requestKey]) return; // its outcome arrived in the meantime
  const { session, text } = updateNotes(id, notes => Object.assign(notes.batches[requestKey], { retried: true }));
  notify('align/send', { requestKey, session, text });
}

function markDelivered({ requestKey, ok, errorCode, message }) {
  const id = /^align-([0-9a-f]+)-b\d+$/.exec(requestKey ?? '')?.[1];
  if (!id || !state.artifacts[id]) return { ok: false };
  if (!loadNotes(id).batches[requestKey]) return { ok: true }; // the first result wins
  updateNotes(id, notes => {
    const batch = notes.batches[requestKey];
    // Back to draft (to be sent later under a new key) only when Cindy clearly refused the first
    // attempt. After a resend, or when the outcome is unknown, it may already be in the task.
    const refused = !ok && !batch.retried && errorCode !== 'DELIVERY_UNCERTAIN' && errorCode !== 'REQUEST_KEY_CONFLICT';
    const next = ok ? 'sent' : refused ? 'draft' : 'uncertain';
    for (const m of notes.items.flatMap(item => item.messages)) if (batch.messages.includes(m.id)) m.state = next;
    delete notes.batches[requestKey];
    notes.lastError = ok ? null : `${errorCode ?? 'SEND_FAILED'}: ${message ?? 'send failed'}`;
  });
  return { ok: true };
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

// Stop a request with this HTTP status. Thrown inside a change, nothing is saved.
function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) fail(413, 'Body too large.');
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

const clip = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const MAX_NOTE = 8000;
const MAX_ANCHORS = 50;

function newDraft(notes, value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) fail(400, 'The note is empty.');
  if (text.length > MAX_NOTE) fail(400, `The note is too long (over ${MAX_NOTE} characters).`);
  return { id: nextId(notes, 'm'), by: 'human', text, state: 'draft' };
}

function cleanAnchor(anchor) {
  const aid = clip(anchor?.aid, 120);
  const quote = clip(anchor?.quote, 1000);
  return aid || quote ? { ...(aid && { aid }), ...(quote && { quote }) } : null;
}

async function handleApi(req, res, id, rest) {
  const method = req.method;
  if (rest === 'events' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write('retry: 1000\n\n');
    connectViewer(state.artifacts[id], res);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000);
    res.on('close', () => clearInterval(ping));
    return;
  }
  if (rest === 'state' && method === 'GET') {
    const notes = loadNotes(id);
    return send(res, 200, { items: notes.items, lastError: notes.lastError ?? null, changed: notes.changed?.aids ?? [] });
  }
  if (method === 'GET') fail(404, 'not found');

  if (req.headers.origin !== `http://127.0.0.1:${state.port}`) fail(403, 'origin');
  const body = await readBody(req);
  // Only a tab opened for the task that owns the page may change it. Older tabs, and pages
  // reached by a link that dropped ?task=, are read-only. Checked after the body has arrived,
  // because another task may take the page over in the meantime.
  const artifact = state.artifacts[id];
  if (req.headers['x-align-task'] !== artifact.session) {
    fail(409, 'This tab is read-only: the page belongs to another task, or was not opened by Align. Ask the AI to open it again with align_open.');
  }
  if (rest === 'send' && method === 'POST') return send(res, 200, sendDrafts(artifact));
  return send(res, 200, updateNotes(id, notes => editNotes(notes, method, rest, body)));
}

// The person's edits to their notes.
function editNotes(notes, method, rest, body) {
  if (rest === 'annotations' && method === 'POST') {
    const given = Array.isArray(body.anchors) ? body.anchors : [];
    if (given.length > MAX_ANCHORS) fail(400, `Too many blocks (over ${MAX_ANCHORS}). Select a larger block around them.`);
    const item = {
      id: nextId(notes, 'n'), anchors: given.map(cleanAnchor).filter(Boolean), status: 'open',
      messages: [newDraft(notes, body.text)],
    };
    notes.items.push(item);
    return item;
  }

  const [, itemId, messages, messageId] = /^annotations\/(n\d+)(?:\/(messages)(?:\/(m\d+))?)?$/.exec(rest) ?? [];
  const item = notes.items.find(i => i.id === itemId);
  if (!item) fail(404, 'not found');

  if (method === 'PATCH' && !messages) {
    if (body.status !== 'open' && body.status !== 'resolved') fail(400, 'status');
    item.status = body.status;
  } else if (method === 'POST' && messages && !messageId) {
    item.messages.push(newDraft(notes, body.text));
    item.status = 'open';
  } else if (method === 'DELETE' && messageId) {
    const index = item.messages.findIndex(m => m.id === messageId && m.by === 'human' && m.state === 'draft');
    if (index < 0) fail(409, 'Only unsent drafts can be withdrawn.');
    item.messages.splice(index, 1);
    if (item.messages.length === 0) notes.items.splice(notes.items.indexOf(item), 1);
  } else {
    fail(405, 'method');
  }
  return { ok: true };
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
  if (ASSETS[rel]) return send(res, 200, await fsp.readFile(ASSETS[rel][0]), ASSETS[rel][1]);
  if (rel.startsWith('__align/')) return handleApi(req, res, artifact.id, rel.slice('__align/'.length));
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method', 'text/plain');

  if (rel === '' || rel.endsWith('/')) rel += rel === '' ? artifact.file : 'index.html';
  const file = path.resolve(artifact.root, rel);
  const real = await fsp.realpath(file).catch(() => null);
  if (!real && rel === artifact.file) return send(res, 200, await fsp.readFile(WAITING_FILE), MIME['.html']);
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
        if (!error.status) log('request failed', req.url, error.stack ?? error.message);
        if (!res.headersSent) send(res, error.status ?? 500, { error: error.message });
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
      annotations: publicItems(artifact.id, { all: all === true }),
    };
  },
  async 'annotations/reply'({ artifact: ref, replies, blocks, session }) {
    return replyAnnotations(requireArtifact(ref, session), replies, blocks);
  },
  delivered: markDelivered,
};

loadState();
// Resident worker: bring the server up right away so open tabs reconnect after a restart, and
// retry batches left pending by the previous run once main.js is listening.
if (Object.keys(state.artifacts).length) {
  ensureServer().catch(error => log('server start failed', error.message));
  const leftovers = leftoverBatches();
  setTimeout(() => {
    for (const batch of leftovers) {
      try { resend(batch); } catch (error) { log('resend failed', batch.requestKey, error.message); }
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
