/* Full-screen reader for class notes. The Telegram phone WebView cannot download an in-memory file,
 * so the pages are drawn here: fitted to the screen width, scrolled vertically, zoomed by pinch or
 * double tap, and redrawn at the screen's pixel density. Nothing is stored or gets an address. */
const CGNoteViewer = (() => {
  const MAX_PAGES = 40, MAX_ZOOM = 4, MAX_PIXELS = 8e6, MAX_SIDE = 4096, GAP = 8;
  const canSave = platform => !/^(android|ios)$/.test(platform || '');

  const clampZoom = z => Math.min(MAX_ZOOM, Math.max(1, z));
  /* Canvas pixels per PDF unit, capped so one page cannot exhaust the phone's memory. */
  const renderScale = (page, cssWidth, zoom, dpr) => Math.min((cssWidth * zoom * (dpr || 1)) / page.width,
    Math.sqrt(MAX_PIXELS / (page.width * page.height)), MAX_SIDE / Math.max(page.width, page.height));
  const zoomScroll = (scroll, focus, from, to) => (scroll + focus) * (to / from) - focus;
  const nearby = (boxes, top, height) => boxes
    .map((b, i) => (b.top + b.height > top - height && b.top < top + 2 * height ? i : -1)).filter(i => i >= 0);
  const current = (boxes, top, height) => {
    const i = boxes.findIndex(b => b.top + b.height > top + height / 2);
    return i < 0 ? boxes.length : i + 1;
  };

  const saveLink = (esc, f, platform) => (canSave(platform) && f && f.url
    ? `<a class="cgr-save" href="${f.url}" download="${esc(f.name)}" target="_blank" rel="noopener">Save</a>` : '');

  function shell(title, esc, f, platform) {
    const save = saveLink(esc, f, platform);
    return `<div class="cgr-bar"><button type="button" class="cgr-back" data-cg="back">‹ Back</button>` +
      `<span class="cgr-title">${esc(title)}</span>${save}<span class="cgr-count" data-cg="count" aria-live="polite"></span></div>` +
      `<div class="cgr-scroll" data-cg="scroll" tabindex="0"><div class="cgr-pages" data-cg="pages"></div></div>`;
  }

  const CSS = `
.cgr{position:fixed;inset:0;z-index:1000;display:flex;flex-direction:column;background:var(--bg,#f5f5fa);color:var(--ink,#201c32);
  padding-top:calc(env(safe-area-inset-top,0px) + var(--tg-content-safe-area-inset-top,0px));padding-bottom:env(safe-area-inset-bottom,0px)}
.cgr-bar{display:flex;align-items:center;gap:10px;min-height:56px;padding:0 12px 0 4px;background:var(--surface,#fff);border-bottom:1px solid var(--line,#e4e2ed)}
.cgr-back,.cgr-save{min-height:54px;min-width:72px;padding:0 10px;display:flex;align-items:center;color:var(--accent,#6442b2);font-size:16px;font-weight:700}
.cgr-back:active,.cgr-save:active{opacity:.55}
.cgr-title{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:15px;font-weight:700}
.cgr-count{font-size:13px;font-variant-numeric:tabular-nums;color:var(--muted,#676479)}
.cgr-scroll{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;touch-action:pan-x pan-y}
.cgr-pages{width:100%}
.cgr-page{position:relative;background:#fff;margin-bottom:${GAP}px;display:flex;align-items:center;justify-content:center;color:#676479;font-size:13px}
.cgr-page canvas,.cgr-page img{position:absolute;inset:0;width:100%;height:100%;display:block}
.cgr-msg{padding:48px 24px;text-align:center;font-size:14px;line-height:1.6}
.cgr-msg button{min-height:54px;padding:0 18px;font-weight:700;color:var(--accent,#6442b2)}`;

  /* The PDF library sits beside the page and is loaded only when a student opens a PDF. */
  async function library(doc) {
    const lib = await import(new URL('vendor/pdf.min.js', doc.baseURI).href);
    lib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', doc.baseURI).href;
    return lib;
  }

  /* o: {title, esc, platform, load: () => Promise<{name,type,bytes,url}>, onClose} */
  function open(doc, o) {
    const win = doc.defaultView;
    if (!doc.getElementById('cgr-style')) {
      const style = doc.createElement('style'); style.id = 'cgr-style'; style.textContent = CSS; doc.head.appendChild(style);
    }
    const root = doc.createElement('div');
    root.className = 'cgr';
    root.setAttribute('role', 'dialog'); root.setAttribute('aria-modal', 'true'); root.setAttribute('aria-label', o.title);
    root.innerHTML = shell(o.title, o.esc, null, o.platform);
    doc.body.appendChild(root);
    const part = name => root.querySelector(`[data-cg="${name}"]`);
    const scroll = part('scroll'), list = part('pages'), count = part('count');
    let open = true, zoom = 1, pages = [], task = null, queue = Promise.resolve(), settle = 0;

    function close() {
      if (!open) return;
      open = false; win.clearTimeout(settle); win.removeEventListener('resize', onResize); doc.removeEventListener('keydown', onKey);
      if (task) task.destroy().catch(() => {});
      root.remove();
      if (o.onClose) o.onClose();
    }
    const message = (text, retry) => {
      list.innerHTML = `<div class="cgr-msg" role="${retry ? 'alert' : 'status'}">${o.esc(text)}${retry ? '<br><button type="button">Try again</button>' : ''}</div>`;
      if (retry) list.querySelector('button').onclick = start;
    };
    const boxes = () => pages.map(p => ({ top: p.box.offsetTop - list.offsetTop, height: p.box.offsetHeight }));

    function draw() {
      if (!open || !pages.length) return;
      const b = boxes(), near = nearby(b, scroll.scrollTop, scroll.clientHeight);
      count.textContent = `${current(b, scroll.scrollTop, scroll.clientHeight)} / ${pages.length}`;
      pages.forEach((p, i) => {
        if (!p.pdf) return;
        if (!near.includes(i)) { /* free the memory of pages far from the screen */
          const old = p.box.querySelector('canvas');
          if (old) { old.width = old.height = 0; old.remove(); p.scale = 0; }
          return;
        }
        queue = queue.then(async () => {
          if (!open) return;
          const size = p.pdf.getViewport({ scale: 1 });
          const scale = renderScale(size, scroll.clientWidth, zoom, win.devicePixelRatio);
          if (p.scale && Math.abs(p.scale - scale) < 0.01) return;
          const viewport = p.pdf.getViewport({ scale }), canvas = doc.createElement('canvas');
          canvas.width = Math.round(viewport.width); canvas.height = Math.round(viewport.height);
          await p.pdf.render({ canvas, canvasContext: canvas.getContext('2d'), viewport }).promise;
          const old = p.box.querySelector('canvas');
          p.scale = scale; p.box.appendChild(canvas);
          if (old) old.remove();
        }).catch(() => { if (open) p.box.firstChild.textContent = `Page ${i + 1} could not be shown.`; });
      });
    }
    const redraw = () => { win.clearTimeout(settle); settle = win.setTimeout(draw, 160); };

    /* x, y: the point on the reader that stays still. */
    function setZoom(z, x, y) {
      const next = clampZoom(z);
      if (next === zoom) return;
      const left = zoomScroll(scroll.scrollLeft, x, zoom, next), top = zoomScroll(scroll.scrollTop, y, zoom, next);
      zoom = next;
      list.style.width = zoom * 100 + '%';
      scroll.scrollLeft = left; scroll.scrollTop = top;
      redraw();
    }
    const at = (px, py) => { const r = scroll.getBoundingClientRect(); return [px - r.left, py - r.top]; };
    const span = t => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    let pinch = null, lastTap = null;
    scroll.addEventListener('touchstart', e => {
      if (e.touches.length === 2) { pinch = { d: span(e.touches), z: zoom }; lastTap = null; }
    }, { passive: true });
    scroll.addEventListener('touchmove', e => {
      lastTap = lastTap && e.touches.length === 1 && Math.hypot(e.touches[0].clientX - lastTap.x, e.touches[0].clientY - lastTap.y) < 12 ? lastTap : null;
      if (!pinch || e.touches.length !== 2) return;
      e.preventDefault();
      const [a, b] = [e.touches[0], e.touches[1]];
      setZoom(pinch.z * span(e.touches) / pinch.d, ...at((a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2));
    }, { passive: false });
    scroll.addEventListener('touchend', e => { if (e.touches.length < 2) pinch = null; }, { passive: true });
    scroll.addEventListener('click', e => {
      if (!pages.length) return;
      const now = Date.now();
      if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 32) {
        setZoom(zoom > 1 ? 1 : 2.5, ...at(e.clientX, e.clientY)); lastTap = null;
      } else lastTap = { t: now, x: e.clientX, y: e.clientY };
    });
    scroll.addEventListener('wheel', e => {
      if (!e.ctrlKey) return;
      e.preventDefault(); setZoom(zoom * Math.exp(-e.deltaY / 100), ...at(e.clientX, e.clientY));
    }, { passive: false });
    scroll.addEventListener('scroll', redraw, { passive: true });
    const onResize = () => redraw(), onKey = e => { if (e.key === 'Escape') close(); };
    win.addEventListener('resize', onResize); doc.addEventListener('keydown', onKey);
    part('back').onclick = close;

    const box = (ratio, label) => {
      const el = doc.createElement('div'); el.className = 'cgr-page'; el.style.aspectRatio = ratio;
      el.innerHTML = `<span>${label}</span>`; list.appendChild(el); return el;
    };

    async function start() {
      if (task) { task.destroy().catch(() => {}); task = null; }
      pages = []; zoom = 1; list.style.width = '100%'; count.textContent = '';
      message('Getting the note…');
      try {
        const f = await o.load();
        if (!open) return;
        if (saveLink(o.esc, f, o.platform) && !root.querySelector('.cgr-save')) count.insertAdjacentHTML('beforebegin', saveLink(o.esc, f, o.platform));
        if (/^image\//.test(f.type)) {
          list.innerHTML = `<div class="cgr-page" style="display:block"><img alt="${o.esc(o.title)}" style="position:static;height:auto" src="${f.url}"></div>`;
          count.textContent = '1 / 1';
          pages = [];
          return;
        }
        if (f.type !== 'application/pdf') return message('This file type cannot be shown on the phone. Please ask your teacher for a PDF.');
        message('Preparing the pages…');
        const lib = await library(doc);
        if (!open) return;
        task = lib.getDocument({ data: f.bytes.slice() }); /* the library takes ownership of what it is given */
        const pdf = await task.promise, total = Math.min(pdf.numPages, MAX_PAGES), found = [];
        for (let n = 1; n <= total; n++) found.push(await pdf.getPage(n));
        if (!open) return;
        list.innerHTML = '';
        pages = found.map((page, i) => {
          const v = page.getViewport({ scale: 1 });
          return { pdf: page, scale: 0, box: box(`${v.width} / ${v.height}`, `Loading page ${i + 1}…`) };
        });
        if (pdf.numPages > total) list.insertAdjacentHTML('beforeend', `<p class="cgr-msg">Showing the first ${total} of ${pdf.numPages} pages.</p>`);
        scroll.scrollTop = 0;
        draw();
      } catch (e) {
        if (open) message('Not opened: ' + (e && e.message || 'please try again'), true);
      }
    }
    start();
    return { close, isOpen: () => open };
  }

  return { open, shell, clampZoom, renderScale, zoomScroll, nearby, current, MAX_PIXELS, MAX_SIDE };
})();
if (typeof module !== 'undefined') module.exports = CGNoteViewer;
