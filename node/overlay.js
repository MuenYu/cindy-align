// Align overlay: injected into every served page. Lets the person pick an element
// (annotate mode) or select text, write a note, and send all drafts to the AI's task.
// Everything lives in a closed-off shadow root so the page's own CSS and scripts
// do not affect it and it does not affect them.
(() => {
  // Only the top page gets the toolbar; frames embedded in it (e.g. comparisons) do not.
  if (window.top !== window) return;
  const artifactId = document.currentScript?.dataset.align;
  if (!artifactId) return;
  const api = `/a/${artifactId}/__align/`;
  const task = new URLSearchParams(location.search).get('task');
  const store = {
    get: (key, fallback) => {
      try { return JSON.parse(sessionStorage.getItem(`align:${artifactId}:${key}`)) ?? fallback; } catch { return fallback; }
    },
    set: (key, value) => {
      try { sessionStorage.setItem(`align:${artifactId}:${key}`, JSON.stringify(value)); } catch { /* ignore */ }
    },
  };

  let items = [];
  let lastError = null;
  let annotating = false;
  let panelOpen = store.get('panel', false);
  let pendingReload = false;
  let composer = null; // { anchor } while the note popup is open
  let focusedItem = null;
  let panelStale = false;
  // Unsaved text in the panel, by box: 'general' (page note) or a thread id (reply). Kept outside
  // the DOM so closing the panel, re-rendering or reloading the page never loses it.
  const typed = store.get('typed', {});
  const setTyped = (key, value) => {
    if (value) typed[key] = value; else delete typed[key];
    store.set('typed', typed);
  };
  const narrow = () => innerWidth < 720;

  // ---------- anchors ----------

  const collapse = s => (s ?? '').replace(/\s+/g, ' ').trim();

  function step(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return `${tag}#${el.id}`;
    let index = 1;
    for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
      if (sib.tagName === el.tagName) index++;
    }
    return `${tag}:nth-of-type(${index})`;
  }

  function pathFrom(el, root) {
    const parts = [];
    for (let node = el; node && node !== root && node.nodeType === 1; node = node.parentElement) {
      parts.unshift(step(node));
      if (node.id && /^[A-Za-z][\w-]*$/.test(node.id) && root === document.documentElement) break;
    }
    return parts.join(' > ');
  }

  function anchorFor(el, quote) {
    const aidEl = el.closest('[data-aid]');
    const anchor = {
      tag: el.tagName.toLowerCase(),
      path: pathFrom(el, document.documentElement),
      text: collapse(el.innerText ?? el.textContent).slice(0, 120),
    };
    if (aidEl) {
      anchor.aid = aidEl.getAttribute('data-aid');
      if (aidEl !== el) anchor.sub = pathFrom(el, aidEl);
    }
    if (quote) anchor.quote = quote;
    return anchor;
  }

  function resolveAnchor(anchor) {
    if (!anchor) return null;
    try {
      if (anchor.aid) {
        const base = document.querySelector(`[data-aid="${CSS.escape(anchor.aid)}"]`);
        if (!base) return null;
        return anchor.sub ? base.querySelector(`:scope > ${anchor.sub}`) ?? base : base;
      }
      const first = anchor.path?.split(' > ')[0] ?? '';
      return anchor.path ? document.querySelector(first.includes('#') ? anchor.path : `html > ${anchor.path}`) : null;
    } catch {
      return null;
    }
  }

  // ---------- network ----------

  async function call(method, rel, body) {
    const headers = { 'X-Align-Task': task ?? '' };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(api + rel, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }

  async function refresh() {
    try {
      const data = await call('GET', 'state');
      items = data.items ?? [];
      lastError = data.lastError;
      // Forget unsaved replies to threads that no longer exist.
      for (const key of Object.keys(typed)) {
        if (key !== 'general' && !items.some(i => i.id === key)) setTyped(key, '');
      }
      render();
    } catch (error) {
      toast(`Could not load annotations: ${error.message}`);
    }
  }

  function connect() {
    const events = new EventSource(api + 'events');
    events.addEventListener('state', refresh);
    events.addEventListener('reload', pageChanged);
    // A reconnect may have missed a reload event while the page was disconnected.
    let connected = false;
    events.onopen = () => {
      refresh();
      if (connected) pageChanged();
      connected = true;
    };
  }

  function pageChanged() {
    if (isBusy()) {
      pendingReload = true;
      render();
    } else {
      reloadPage();
    }
  }

  function reloadPage() {
    store.set('scroll', [scrollX, scrollY]);
    location.reload();
  }

  // ---------- UI ----------

  const host = document.createElement('align-overlay');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
<style>
  :host { color-scheme: light dark; }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif; }
  .ui { --bg: #ffffff; --fg: #1d1d1f; --muted: #6e6e73; --line: rgba(0,0,0,.12); --accent: #6d4aff; --accent-fg: #fff;
        --draft: #b25e00; --ai: #0a7d4f; --shadow: 0 8px 28px rgba(0,0,0,.18); --soft: rgba(109,74,255,.08); }
  @media (prefers-color-scheme: dark) {
    .ui { --bg: #232326; --fg: #f2f2f4; --muted: #a1a1a8; --line: rgba(255,255,255,.14); --accent: #9b85ff; --accent-fg: #14121f;
          --draft: #f0a24a; --ai: #4fd39b; --shadow: 0 8px 28px rgba(0,0,0,.55); --soft: rgba(155,133,255,.14); }
  }
  .ui { color: var(--fg); font-size: 13px; line-height: 1.45; }
  button { font: inherit; color: inherit; cursor: pointer; border: 1px solid var(--line); background: var(--bg); border-radius: 8px; padding: 5px 10px; }
  button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); font-weight: 600; }
  button.primary:disabled { opacity: .45; cursor: default; }
  button.on { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
  button.link { border: none; background: none; padding: 2px 4px; color: var(--muted); }
  button.link:hover { color: var(--fg); }
  textarea { width: 100%; min-height: 64px; resize: vertical; font: inherit; color: var(--fg); background: transparent;
             border: 1px solid var(--line); border-radius: 8px; padding: 7px 9px; outline: none; }
  textarea:focus { border-color: var(--accent); }
  .bar { position: fixed; right: 16px; bottom: 16px; display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 6px; max-width: calc(100vw - 32px);
         background: var(--bg); border: 1px solid var(--line); border-radius: 12px; box-shadow: var(--shadow); pointer-events: auto; }
  .bar .notice { color: var(--draft); padding: 0 4px; }
  .hl { position: fixed; pointer-events: none; border: 2px solid var(--accent); background: var(--soft); border-radius: 4px; display: none; }
  .hl .tag { position: absolute; left: -2px; top: -20px; background: var(--accent); color: var(--accent-fg); font-size: 11px;
             padding: 1px 6px; border-radius: 4px 4px 0 0; white-space: nowrap; }
  .pin { position: fixed; width: 22px; height: 22px; margin: -11px 0 0 -11px; border-radius: 11px 11px 11px 2px; background: var(--accent);
         color: var(--accent-fg); font-size: 11px; font-weight: 700; display: grid; place-items: center; pointer-events: auto; cursor: pointer;
         box-shadow: 0 2px 6px rgba(0,0,0,.3); border: 2px solid var(--bg); }
  .pin.draft { background: var(--draft); }
  .pop { position: fixed; width: min(320px, calc(100vw - 16px)); padding: 10px; background: var(--bg); border: 1px solid var(--line); border-radius: 12px;
         box-shadow: var(--shadow); pointer-events: auto; }
  .pop .target { color: var(--muted); font-size: 12px; margin-bottom: 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row { display: flex; gap: 6px; justify-content: flex-end; align-items: center; margin-top: 8px; }
  .row .hint { margin-right: auto; color: var(--muted); font-size: 11px; }
  .sel { position: fixed; pointer-events: auto; display: none; }
  .panel { position: fixed; top: 0; right: 0; bottom: 0; width: min(380px, 92vw); background: var(--bg); border-left: 1px solid var(--line);
           box-shadow: var(--shadow); pointer-events: auto; display: flex; flex-direction: column; }
  .panel header { display: flex; align-items: center; gap: 8px; padding: 12px 14px; border-bottom: 1px solid var(--line); }
  .panel header h1 { font-size: 14px; margin: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .list { flex: 1; overflow: auto; padding: 10px 12px 90px; display: flex; flex-direction: column; gap: 10px; }
  .item { border: 1px solid var(--line); border-radius: 10px; padding: 9px 10px; }
  .item.focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--soft); }
  .item.resolved { opacity: .6; }
  .item .head { display: flex; gap: 6px; align-items: center; color: var(--muted); font-size: 12px; }
  .item .head .num { font-weight: 700; color: var(--fg); }
  .item .head .where { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
  .item .head .where.lost { color: var(--draft); }
  .quote { border-left: 3px solid var(--line); padding-left: 8px; margin: 6px 0; color: var(--muted); white-space: pre-wrap; }
  .msg { margin-top: 6px; word-break: break-word; }
  .msg .text { white-space: pre-wrap; }
  .bar.left { right: auto; left: 16px; }
  .msg .who { font-size: 11px; font-weight: 600; margin-right: 6px; }
  .msg.ai .who { color: var(--ai); }
  .msg .state { font-size: 11px; color: var(--muted); margin-left: 6px; }
  .msg .state.draft { color: var(--draft); }
  .reply { margin-top: 8px; }
  .reply textarea { min-height: 40px; }
  .general { padding: 10px 12px; border-bottom: 1px solid var(--line); }
  .empty { color: var(--muted); text-align: center; padding: 24px 8px; }
  .error { color: var(--draft); font-size: 12px; padding: 8px 12px 0; }
  .toast { position: fixed; left: 50%; bottom: 72px; transform: translateX(-50%); background: var(--fg); color: var(--bg);
           padding: 7px 12px; border-radius: 8px; pointer-events: none; opacity: 0; transition: opacity .2s; }
  .toast.show { opacity: 1; }
</style>
<div class="ui">
  <div class="hl"><span class="tag"></span></div>
  <div class="pins"></div>
  <button class="sel primary" data-act="select-note">Annotate selection</button>
  <div class="pop-slot"></div>
  <div class="panel-slot"></div>
  <div class="bar"></div>
  <div class="toast"></div>
</div>`;
  const $ = selector => root.querySelector(selector);
  const hl = $('.hl');
  const selButton = $('.sel');

  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  let toastTimer;
  function toast(text) {
    const el = $('.toast');
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
  }

  const draftCount = () => items.reduce((n, item) => n + item.messages.filter(m => m.by === 'human' && m.state === 'draft').length, 0);
  const openItems = () => items.filter(i => i.status === 'open');
  const numberOf = item => items.indexOf(item) + 1;

  function describe(anchor) {
    if (!anchor) return 'Whole page';
    const name = anchor.aid ? `[${anchor.aid}]` : `<${anchor.tag}>`;
    return anchor.text ? `${name} ${anchor.text}` : name;
  }

  const STATE_LABEL = { draft: 'Not sent', pending: 'Sending…', sent: 'Sent', uncertain: 'Delivery unknown: check the task' };

  const isBusy = () => Object.keys(typed).length > 0 || (!!composer && !!root.querySelector('.pop textarea')?.value.trim());

  function renderBar() {
    const drafts = draftCount();
    $('.bar').classList.toggle('left', panelOpen);
    $('.bar').innerHTML = `
      ${task ? '' : '<span class="notice" title="Ask the AI to open the page again with align_open">Read-only tab</span>'}
      ${pendingReload ? '<button class="link notice" data-act="reload" title="The AI changed the page">Page updated · Reload</button>' : ''}
      <button data-act="toggle-annotate" class="${annotating ? 'on' : ''}" title="Pick an element to annotate (A); Esc to stop">${annotating ? 'Picking… Esc' : '✎ Annotate'}</button>
      <button data-act="toggle-panel" class="${panelOpen ? 'on' : ''}" title="Annotations">💬 ${openItems().length}</button>
      <button data-act="send" class="primary" ${drafts ? '' : 'disabled'} title="Send all unsent notes to the AI (⌘⇧↵)">Send to AI${drafts ? ` · ${drafts}` : ''}</button>`;
  }

  function renderPanel() {
    const slot = $('.panel-slot');
    if (!panelOpen) { slot.innerHTML = ''; return; }
    // Do not rebuild the panel under a box the person is typing in; catch up when they leave it.
    const active = root.activeElement;
    if (active?.tagName === 'TEXTAREA' && active.closest('.panel')) { panelStale = true; return; }
    panelStale = false;
    const keepScroll = slot.querySelector('.list')?.scrollTop ?? 0;
    const shown = [...items].sort((a, b) => (a.status === b.status ? 0 : a.status === 'open' ? -1 : 1));
    slot.innerHTML = `
      <div class="panel">
        <header><h1>Annotations · ${esc(document.title || 'Align')}</h1><button class="link" data-act="toggle-panel">✕</button></header>
        ${lastError ? `<div class="error">Last send failed: ${esc(lastError)}</div>` : ''}
        <div class="general">
          <textarea data-box="general" placeholder="A note on the whole page…">${esc(typed.general ?? '')}</textarea>
          <div class="row"><span class="hint">⌘↵ save as draft</span><button data-act="submit" data-box="general">Add</button></div>
        </div>
        <div class="list">
          ${shown.length ? shown.map(item => {
            const lost = item.anchor && !resolveAnchor(item.anchor);
            const canDelete = item.messages.every(m => m.by === 'human' && m.state === 'draft');
            return `
            <div class="item ${item.status} ${focusedItem === item.id ? 'focus' : ''}" data-item="${item.id}">
              <div class="head">
                <span class="num">#${numberOf(item)}</span>
                <span class="where ${lost ? 'lost' : ''}" data-act="locate" title="${lost ? 'The element is no longer on the page' : 'Show on the page'}">${esc(describe(item.anchor))}${lost ? ' (not found)' : ''}</span>
                ${item.status === 'open'
                  ? '<button class="link" data-act="resolve" title="Resolve">✓</button>'
                  : '<button class="link" data-act="reopen" title="Reopen">↺</button>'}
                ${canDelete ? '<button class="link" data-act="delete" title="Delete">🗑</button>' : ''}
              </div>
              ${item.anchor?.quote ? `<div class="quote">${esc(item.anchor.quote)}</div>` : ''}
              ${item.messages.map(m => `
                <div class="msg ${m.by}">
                  <span class="who">${m.by === 'ai' ? 'AI' : 'Me'}</span><span class="text">${esc(m.text)}</span>
                  ${m.by === 'human' ? `<span class="state ${m.state}">${STATE_LABEL[m.state] ?? ''}</span>` : ''}
                  ${m.by === 'human' && m.state === 'draft' ? `<button class="link" data-act="delete-msg" data-msg="${m.id}">Withdraw</button>` : ''}
                </div>`).join('')}
              ${item.status === 'open' || typed[item.id] ? `
                <div class="reply">
                  <textarea data-box="${item.id}" placeholder="Reply or follow up…">${esc(typed[item.id] ?? '')}</textarea>
                  <div class="row"><button data-act="submit" data-box="${item.id}">Add reply</button></div>
                </div>` : ''}
            </div>`;
          }).join('') : '<div class="empty">No annotations yet. Click “✎ Annotate” and pick an element, or select some text.</div>'}
        </div>
      </div>`;
    slot.querySelector('.list').scrollTop = keepScroll;
  }

  function renderPins() {
    const layer = $('.pins');
    layer.innerHTML = '';
    for (const item of openItems()) {
      const el = resolveAnchor(item.anchor);
      if (!el) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight || (rect.width === 0 && rect.height === 0)) continue;
      const pin = document.createElement('div');
      const draft = item.messages.some(m => m.by === 'human' && m.state === 'draft');
      pin.className = `pin${draft ? ' draft' : ''}`;
      pin.textContent = numberOf(item);
      pin.title = item.messages[0]?.text ?? '';
      pin.style.left = `${Math.max(12, rect.left)}px`;
      pin.style.top = `${Math.max(12, rect.top)}px`;
      pin.dataset.act = 'pin';
      pin.dataset.item = item.id;
      layer.appendChild(pin);
    }
  }

  function render() {
    renderBar();
    renderPanel();
    renderPins();
  }

  function showHighlight(el, label) {
    if (!el) { hl.style.display = 'none'; return; }
    const rect = el.getBoundingClientRect();
    Object.assign(hl.style, { display: 'block', left: `${rect.left - 2}px`, top: `${rect.top - 2}px`, width: `${rect.width + 4}px`, height: `${rect.height + 4}px` });
    hl.querySelector('.tag').textContent = label;
  }

  // ---------- composer ----------

  function openComposer(anchor, rect) {
    composer = { anchor };
    const pop = $('.pop-slot');
    pop.innerHTML = `
      <div class="pop">
        <div class="target">${esc(anchor.quote ? `“${anchor.quote.slice(0, 60)}”` : describe(anchor))}</div>
        <textarea placeholder="Your thought, question or requested change…"></textarea>
        <div class="row"><span class="hint">⌘↵ save as draft</span><button data-act="cancel-note">Cancel</button><button class="primary" data-act="save-note">Save</button></div>
      </div>`;
    const box = pop.querySelector('.pop');
    const left = Math.max(8, Math.min(rect.left, innerWidth - box.offsetWidth - 8));
    const below = rect.bottom + 8;
    const top = below + 170 < innerHeight ? below : Math.max(8, rect.top - 178);
    Object.assign(box.style, { left: `${left}px`, top: `${top}px` });
    box.querySelector('textarea').focus();
  }

  function closeComposer() {
    composer = null;
    $('.pop-slot').innerHTML = '';
    showHighlight(null);
    if (pendingReload && !isBusy()) reloadPage();
  }

  async function saveComposer() {
    const text = root.querySelector('.pop textarea')?.value.trim();
    if (!text || !composer) return;
    try {
      await call('POST', 'annotations', { anchor: composer.anchor, text });
      closeComposer();
      await refresh();
      toast('Saved as a draft. Send when you are ready.');
    } catch (error) {
      toast(`Could not save: ${error.message}`);
    }
  }

  // ---------- annotate mode ----------

  const isOurs = target => target === host || host.contains(target);

  function closePanelIfNarrow() {
    if (panelOpen && narrow()) { panelOpen = false; store.set('panel', false); render(); }
  }

  function setAnnotating(on) {
    annotating = on;
    if (on) closePanelIfNarrow();
    if (!on) showHighlight(null);
    document.documentElement.style.cursor = on ? 'crosshair' : '';
    renderBar();
  }

  document.addEventListener('mousemove', event => {
    if (!annotating || composer || isOurs(event.target)) return;
    const el = event.target;
    if (el.nodeType !== 1 || el === document.documentElement) return;
    const aid = el.closest('[data-aid]')?.getAttribute('data-aid');
    showHighlight(el, aid ? `${el.tagName.toLowerCase()} · ${aid}` : el.tagName.toLowerCase());
  }, true);

  for (const type of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick']) {
    document.addEventListener(type, event => {
      if (!annotating || isOurs(event.target)) return;
      event.preventDefault();
      event.stopPropagation();
      if (type !== 'click' || composer) return;
      const el = event.target;
      if (el.nodeType !== 1 || el === document.documentElement || el === document.body) return;
      const rect = el.getBoundingClientRect();
      setAnnotating(false);
      showHighlight(el, el.tagName.toLowerCase());
      openComposer(anchorFor(el), rect);
    }, true);
  }

  // ---------- text selection ----------

  let selectionAnchor = null;
  document.addEventListener('selectionchange', () => {
    const selection = document.getSelection();
    const quote = collapse(selection?.toString());
    if (!quote || annotating || composer || !selection.rangeCount) {
      selButton.style.display = 'none';
      selectionAnchor = null;
      return;
    }
    const range = selection.getRangeAt(0);
    const elementOf = node => (node && node.nodeType !== 1 ? node.parentElement : node);
    let el = elementOf(range.commonAncestorContainer);
    if (!el || isOurs(el)) return;
    // A selection that spills into the next block (e.g. a triple-click) has a broad common
    // ancestor such as <body>; pin it to the annotatable block where it starts instead.
    if (!el.closest('[data-aid]')) {
      const start = elementOf(range.startContainer)?.closest('[data-aid]');
      if (start) el = start;
    }
    const rect = range.getBoundingClientRect();
    selectionAnchor = { anchor: anchorFor(el, quote.slice(0, 1000)), rect };
    Object.assign(selButton.style, {
      display: 'block',
      left: `${Math.min(rect.right, innerWidth - 120)}px`,
      top: `${rect.bottom + 6 + 32 < innerHeight ? rect.bottom + 6 : rect.top - 36}px`,
    });
  });

  // ---------- actions ----------

  async function sendDrafts() {
    if (!draftCount()) return;
    try {
      const result = await call('POST', 'send', { task });
      toast(result.sent ? `Sending ${result.sent} to the AI` : 'Nothing to send');
      await refresh();
    } catch (error) {
      toast(`Send failed: ${error.message}`);
    }
  }

  // Save a panel box as a draft: a page-level note, or a reply in a thread.
  async function submitBox(key) {
    const box = root.querySelector(`textarea[data-box="${key}"]`);
    const text = box?.value;
    if (!text?.trim()) return;
    await call('POST', key === 'general' ? 'annotations' : `annotations/${key}/messages`, { anchor: null, text });
    // Clear only if nothing was typed while the request was in flight.
    if (box.value === text) { box.value = ''; setTyped(key, ''); }
  }

  function locate(itemId) {
    const item = items.find(i => i.id === itemId);
    const el = item && resolveAnchor(item.anchor);
    if (!el) return;
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => showHighlight(el, `#${numberOf(item)}`), 350);
    setTimeout(() => { if (!composer && !annotating) showHighlight(null); }, 2200);
  }

  root.addEventListener('click', async event => {
    const target = event.target.closest('[data-act]');
    if (!target) return;
    const act = target.dataset.act;
    const itemId = target.closest('[data-item]')?.dataset.item;
    try {
      if (act === 'toggle-annotate') setAnnotating(!annotating);
      else if (act === 'toggle-panel') { panelOpen = !panelOpen; store.set('panel', panelOpen); render(); }
      else if (act === 'send') await sendDrafts();
      else if (act === 'reload') reloadPage();
      else if (act === 'save-note') await saveComposer();
      else if (act === 'cancel-note') closeComposer();
      else if (act === 'select-note' && selectionAnchor) {
        const { anchor, rect } = selectionAnchor;
        selButton.style.display = 'none';
        openComposer(anchor, rect);
      } else if (act === 'pin') {
        panelOpen = true; store.set('panel', true); focusedItem = itemId; render();
        root.querySelector(`[data-item="${itemId}"].item`)?.scrollIntoView({ block: 'nearest' });
      } else if (act === 'locate') { focusedItem = itemId; closePanelIfNarrow(); renderPanel(); locate(itemId); }
      else if (act === 'resolve' || act === 'reopen') {
        await call('PATCH', `annotations/${itemId}`, { status: act === 'resolve' ? 'resolved' : 'open' });
      } else if (act === 'delete') await call('DELETE', `annotations/${itemId}`);
      else if (act === 'delete-msg') await call('DELETE', `annotations/${itemId}/messages/${target.dataset.msg}`);
      else if (act === 'submit') await submitBox(target.dataset.box);
    } catch (error) {
      toast(error.message);
    }
  });

  root.addEventListener('input', event => {
    const box = event.target;
    if (box.dataset?.box) setTyped(box.dataset.box, box.value.trim() ? box.value : '');
  });
  root.addEventListener('focusout', () => {
    setTimeout(() => {
      if (panelStale && root.activeElement?.tagName !== 'TEXTAREA') renderPanel();
      if (pendingReload && !isBusy()) reloadPage();
    });
  });

  root.addEventListener('mouseover', event => {
    const where = event.target.closest('.item');
    if (!where || composer || annotating) return;
    const item = items.find(i => i.id === where.dataset.item);
    const el = item && resolveAnchor(item.anchor);
    showHighlight(el, el ? `#${numberOf(item)}` : '');
  });
  root.addEventListener('mouseout', event => {
    if (event.target.closest('.item') && !composer && !annotating) showHighlight(null);
  });

  root.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.repeat && !event.isComposing) {
      event.preventDefault();
      const box = event.target;
      if (event.shiftKey) return void sendDrafts();
      if (box.closest('.pop')) return void saveComposer();
      if (box.dataset.box) return void submitBox(box.dataset.box).catch(error => toast(error.message));
    }
    if (event.key === 'Escape' && composer) closeComposer();
    event.stopPropagation();
  });

  const typing = el => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  // Bubble phase, so the page's own key handlers run first and can claim a key.
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      if (annotating) setAnnotating(false);
      else if (composer) closeComposer();
      return;
    }
    if (event.defaultPrevented || event.repeat || event.isComposing || event.target === host) return;
    if (typing(event.composedPath()[0])) return;
    if (event.key === 'Enter' && event.shiftKey && (event.metaKey || event.ctrlKey)) { event.preventDefault(); void sendDrafts(); return; }
    if ((event.key === 'a' || event.key === 'A') && !event.metaKey && !event.ctrlKey && !event.altKey) setAnnotating(!annotating);
  });

  let pinFrame = 0;
  const schedulePins = () => {
    if (pinFrame) return;
    pinFrame = requestAnimationFrame(() => { pinFrame = 0; renderPins(); });
  };
  addEventListener('scroll', schedulePins, true);
  addEventListener('resize', schedulePins);
  setInterval(schedulePins, 1000);

  // ---------- boot ----------

  function boot() {
    document.documentElement.appendChild(host);
    const scroll = store.get('scroll', null);
    if (scroll) {
      store.set('scroll', null);
      requestAnimationFrame(() => scrollTo(scroll[0], scroll[1]));
    }
    render();
    connect();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
