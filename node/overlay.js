// Align overlay: injected into every served page. It reloads the page when the AI changes it, marks
// the blocks that changed, and makes every block selectable with Cindy's built-in annotation.
(() => {
  // Only the top page; frames embedded in it (e.g. comparisons) are part of the page.
  if (window.top !== window) return;
  const { align: id, port, changed: changedJson } = document.currentScript?.dataset ?? {};
  if (!id) return;
  const changed = new Set(JSON.parse(changedJson));
  const scrollKey = `align:${id}:scroll`;

  // ---------- reload ----------

  function reload() {
    try { sessionStorage.setItem(scrollKey, JSON.stringify([scrollX, scrollY])); } catch { /* ignore */ }
    location.reload();
  }

  function restoreScroll() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(scrollKey));
      sessionStorage.removeItem(scrollKey);
      if (saved) scrollTo(saved[0], saved[1]);
    } catch { /* ignore */ }
  }

  function connect() {
    // On the phone, Cindy serves a copy of the page from the phone itself. It passes on only finished
    // responses, never a stream, and keeps what it loaded: the person closes the page and opens it again.
    if (location.port !== port) return;
    const events = new EventSource(`/a/${id}/__align/events`);
    events.addEventListener('reload', reload);
    // A reconnect may have missed a reload event while the page was disconnected.
    let connected = false;
    events.onopen = () => {
      if (connected) reload();
      connected = true;
    };
  }

  // ---------- change marks ----------

  // A bar left of each block the AI changed last; not of blocks inside another one. In a shadow
  // root, so the page's CSS does not affect the bars.
  const host = document.createElement('align-overlay');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; z-index: 2147483646; pointer-events: none;';
  const bars = host.attachShadow({ mode: 'open' });

  function drawBars() {
    bars.replaceChildren();
    const els = [...document.querySelectorAll('[data-aid]')].filter(el => changed.has(el.dataset.aid));
    for (const el of els) {
      if (els.some(other => other !== el && other.contains(el))) continue;
      const rect = el.getBoundingClientRect();
      if (!rect.height || rect.bottom < 0 || rect.top > innerHeight) continue;
      const bar = document.createElement('div');
      bar.style.cssText = `position: fixed; width: 3px; border-radius: 2px; background: light-dark(#2f7de1, #7cb6ff); color-scheme: light dark;
        left: ${Math.max(2, rect.left - 8)}px; top: ${rect.top + 2}px; height: ${rect.height - 4}px;`;
      bars.append(bar);
    }
  }

  // ---------- Cindy's annotation ----------

  // Cindy selects the innermost HTML element under the pointer, never an SVG one, and names it by
  // its `id`. So while its annotation is on, each SVG block is covered by a transparent HTML
  // element with the block's text, and every block's data-aid is also its id.
  let annotating = false;
  const covers = new Map(); // SVG block -> its cover
  const named = []; // HTML blocks given an id

  // Cindy does not announce the mode. It adds one unnamed full-screen <div> directly under <html>.
  const isCindyLayer = el => el.localName === 'div' && !el.id && el.style.position === 'fixed' && el.style.zIndex === '2147483647';

  function checkAnnotating() {
    const on = [...document.documentElement.children].some(isCindyLayer);
    if (on === annotating) return;
    annotating = on;
    if (on) prepareBlocks(); else restoreBlocks();
  }

  function prepareBlocks() {
    for (const el of document.querySelectorAll('[data-aid]')) {
      const { aid } = el.dataset;
      const free = !document.getElementById(aid);
      if (el instanceof HTMLElement) {
        if (free && !el.id) { el.id = aid; named.push(el); }
        continue;
      }
      const cover = document.createElement('div');
      if (free || el.id === aid) cover.id = aid;
      cover.textContent = el.textContent.replace(/\s+/g, ' ').trim();
      covers.set(el, cover);
      document.documentElement.append(cover);
    }
    placeCovers();
  }

  function restoreBlocks() {
    for (const cover of covers.values()) cover.remove();
    covers.clear();
    for (const el of named.splice(0)) el.removeAttribute('id');
  }

  function placeCovers() {
    for (const [el, cover] of covers) {
      const rect = el.getBoundingClientRect();
      const shown = rect.width && rect.height && el.checkVisibility({ visibilityProperty: true });
      cover.style.cssText = `all: initial; position: fixed; z-index: 2147483645; overflow: hidden; color: transparent; user-select: none;
        display: ${shown ? 'block' : 'none'}; left: ${rect.left}px; top: ${rect.top}px; width: ${rect.width}px; height: ${rect.height}px;`;
    }
  }

  // ---------- start ----------

  let frame = 0;
  const update = () => { frame ||= requestAnimationFrame(() => { frame = 0; drawBars(); placeCovers(); }); };

  document.documentElement.append(host);
  requestAnimationFrame(restoreScroll);
  update();
  addEventListener('scroll', update, true);
  addEventListener('resize', update);
  setInterval(update, 1000); // the page may change its own layout
  new MutationObserver(checkAnnotating).observe(document.documentElement, { childList: true });
  checkAnnotating();
  connect();
})();
