"use strict";
{
// ---------- platform layer: where the app runs decides how it saves, prints, shares and opens files ----------
// 'native'  = inside the iPhone/iPad or Android store app (Capacitor)
// 'preview' = the private claude.ai preview (saves through the page's download permission; no print or share)
// 'web'     = any browser, the installed web app, and the Windows (Microsoft Store) app
const CAP = window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform() ? window.Capacitor : null;
const PLATFORM = CAP ? 'native' : (window.UD_BUILD === 'preview' ? 'preview' : 'web');
// The phone apps load native/plugins.js first, which puts the plugins on window.UDPlugins.
const plug = n => (CAP && ((window.UDPlugins && window.UDPlugins[n]) || (CAP.Plugins && CAP.Plugins[n]))) || null;

// claude.ai preview capabilities (downloads). Not used anywhere else.
const caps = {};
function getCap(name, wait = 8000) {
  if (!caps[name]) {
    caps[name] = (async () => {
      try { if (window.claude && window.claude.use) return await window.claude.use(name); } catch (e) { }
      return null;
    })();
  }
  return Promise.race([caps[name], sleep(wait).then(() => null)]);
}
if (PLATFORM === 'preview') setTimeout(() => { getCap('downloads'); }, 0);

const toBlob = (data, type) => data instanceof Blob ? data : new Blob([data], { type: type || mimeOf('x.bin') });
function mimeOf(name) {
  return ({ pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', csv: 'text/csv', zip: 'application/zip', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', svg: 'image/svg+xml', txt: 'text/plain' })[extOf(name)] || 'application/octet-stream';
}
const blobToBase64 = b => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(',')[1] || ''); r.onerror = rej; r.readAsDataURL(b); });
async function nativeTempFile(name, blob) {
  const fs = plug('Filesystem');
  const safe = String(name).replace(/[\\/:*?"<>|]+/g, '-');
  const r = await fs.writeFile({ path: 'out/' + safe, data: await blobToBase64(blob), directory: 'CACHE', recursive: true });
  return r.uri;
}

// Save a file the user made. Phones: the share sheet (Save to Files, Drive, email...). Computers: a save box or Downloads.
async function saveFile(name, data) {
  const blob = toBlob(data, mimeOf(name));
  if (PLATFORM === 'preview') {
    const d = await getCap('downloads');
    if (!d) { await dialog({ title: 'Saving isn’t available here', text: 'Saving works when this preview is opened from its claude.ai link in a browser or the Claude app.', acts: [{ label: 'OK', pri: 1 }] }); return false; }
    try { await d.save({ filename: name, data: blob }); toast('Saved ' + name); return true; }
    catch (e) {
      const c = e && e.code;
      toast(c === 'declined' ? 'Not saved' : c === 'too_large' ? 'That file is too large to save here.' : 'Could not save: ' + ((e && (e.message || e.code)) || 'unknown problem'));
      return false;
    }
  }
  if (PLATFORM === 'native') {
    try {
      const uri = await nativeTempFile(name, blob);
      await plug('Share').share({ title: name, files: [uri], dialogTitle: 'Save or send ' + name });
      return true;
    } catch (e) { if (/cancel/i.test((e && e.message) || '')) { toast('Not saved'); return false; } fail(e); return false; }
  }
  // web: a real "Save as" box where the browser has one, otherwise a normal download
  if (window.showSaveFilePicker && !isPhone()) {
    try {
      const ext = extOf(name);
      const h = await window.showSaveFilePicker({ suggestedName: name, types: ext ? [{ description: ext.toUpperCase() + ' file', accept: { [mimeOf(name)]: ['.' + ext] } }] : undefined });
      const w = await h.createWritable(); await w.write(blob); await w.close();
      toast('Saved ' + name); return true;
    } catch (e) { if (e && e.name === 'AbortError') { toast('Not saved'); return false; } }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  toast('Saved ' + name + ' to Downloads');
  return true;
}

// Share to another app (a label printer's own app, mail, messages...).
const canShareFiles = () => PLATFORM === 'native' ? !!plug('Share') : PLATFORM === 'web' && !!(navigator.canShare && navigator.canShare({ files: [new File([''], 'a.pdf', { type: 'application/pdf' })] }));
async function shareFile(name, data) {
  const blob = toBlob(data, mimeOf(name));
  if (PLATFORM === 'native') { const uri = await nativeTempFile(name, blob); await plug('Share').share({ title: name, files: [uri], dialogTitle: 'Send ' + name + ' to…' }); return true; }
  try { await navigator.share({ files: [new File([blob], name, { type: blob.type })], title: name }); return true; }
  catch (e) { if (e && e.name === 'AbortError') return false; throw e; }
}

// Print a PDF through the device's own print menu.
const canPrint = () => PLATFORM === 'native' ? !!plug('Printer') : PLATFORM === 'web';
async function printPdfBytes(name, bytes, opts = {}) {
  if (PLATFORM === 'native') {
    await plug('Printer').printBase64({ name: baseName(name), data: await blobToBase64(new Blob([bytes], { type: 'application/pdf' })), mimeType: 'application/pdf' });
    return;
  }
  const job = await preparePrint(bytes, opts);
  job.go();
}
// Web: draw each page as a sharp picture into a print-only area and size the paper to match. This runs BEFORE
// the person taps Print, so the tap can open the print box straight away (Safari on iPhone and iPad only opens
// it when the call comes right from a tap). Works the same in Chrome, Edge, Safari and Firefox.
async function preparePrint(bytes, opts = {}) {
  const doc = await pdfDocFrom(bytes);
  const n = Math.min(doc.numPages, 80);
  const first = (await doc.getPage(1)).getViewport({ scale: 1 });
  const dpi = opts.dpi || (Math.max(first.width, first.height) <= 8.5 * 72 ? 300 : 200);
  const b = busy('Getting the pages ready…');
  const area = document.createElement('div'); area.id = 'printArea';
  const st = document.createElement('style');
  // Each page is one picture with a fixed size in inches, a little smaller than the paper, in plain page flow
  // (no pinned or stretched boxes, which Safari prints blank or across two pages). The room left over covers the
  // printer's own margins, so one page of the file is always one sheet or label in Safari, Chrome and the rest.
  const W = (first.width / 72).toFixed(3) + 'in', Hh = (first.height / 72).toFixed(3) + 'in';
  const fitIn = (pw, ph) => { const k = Math.min((first.width / 72 - 0.3) / pw, (first.height / 72 - 0.75) / ph, 1); return [(pw * k).toFixed(3) + 'in', (ph * k).toFixed(3) + 'in']; };
  st.textContent = `@page{size:${W} ${Hh};margin:0}
@media print{html,body{background:#fff!important;padding:0!important;margin:0!important;min-height:0!important;height:auto!important;overflow:visible!important}body>*:not(#printArea){display:none!important}#printArea{display:block!important;margin:0;padding:0;line-height:0;font-size:0}#printArea .pp{display:block;margin:0;padding:0;page-break-after:always;break-after:page;page-break-inside:avoid;break-inside:avoid}#printArea .pp:last-child{page-break-after:auto;break-after:auto}#printArea img{display:block;margin:0 auto;max-width:100%;height:auto}}
#printArea{display:none}`;
  try {
    for (let i = 1; i <= n; i++) {
      b.set(n > 1 ? `Getting page ${i} of ${n} ready…` : 'Getting it ready…');
      const c = await renderPdfPage(doc, i, Math.round(first.width / 72 * dpi));
      const img = new Image(); img.alt = ''; img.src = URL.createObjectURL(await canvasBlob(c, 'image/png'));
      await new Promise(r => { img.onload = r; img.onerror = r; });
      const pg = (await doc.getPage(i)).getViewport({ scale: 1 }); const [iw, ih] = fitIn(pg.width / 72, pg.height / 72); img.style.width = iw; img.style.height = 'auto';
      const pp = document.createElement('div'); pp.className = 'pp'; pp.appendChild(img); area.appendChild(pp);
    }
  } finally { b.done(); }
  let timer = 0;
  const clean = () => { clearTimeout(timer); area.querySelectorAll('img').forEach(i => URL.revokeObjectURL(i.src)); area.remove(); st.remove(); window.removeEventListener('afterprint', clean); };
  return {
    pages: n,
    // must be called straight from a tap: no waiting before window.print()
    go() {
      document.head.appendChild(st); document.body.appendChild(area);
      window.addEventListener('afterprint', clean);
      window.print();
      timer = setTimeout(() => { if (area.isConnected) clean(); }, 120000);
    },
    clean
  };
}

// ---------- files coming in from other apps ("Open with", Share to this app, installed web app) ----------
function incomingFiles(files) {
  files = (files || []).filter(Boolean);
  if (!files.length) return;
  const go = async () => {
    if (leaveGuard && !(await leaveGuard())) return; leaveGuard = null;
    if (files.length > 1) { const allImg = files.every(isImg); openList(allImg ? 'batch' : 'combine'); return addListFiles(files); }
    return openFile(files[0]);
  };
  setTimeout(() => go().catch(fail), 0);
}
function bootIncoming() {
  // Installed web app on Windows, ChromeOS and Android: file handlers from the manifest
  if ('launchQueue' in window) window.launchQueue.setConsumer(async p => { if (p.files && p.files.length) incomingFiles(await Promise.all(p.files.map(h => h.getFile()))); });
  // Installed web app on Android: shared files, kept for us by the service worker
  if (/[?&]shared=1/.test(location.search) && 'caches' in window) {
    (async () => {
      const c = await caches.open('ud-shared'); const ks = await c.keys(); const out = [];
      for (const k of ks) { const r = await c.match(k); const b = await r.blob(); out.push(new File([b], decodeURIComponent(r.headers.get('x-name') || 'shared'), { type: b.type })); await c.delete(k); }
      history.replaceState(null, '', location.pathname);
      incomingFiles(out);
    })().catch(console.warn);
  }
  // Store app: "Open in Universal Doc" from Files, mail and other apps
  const app = plug('App');
  if (app) {
    const take = async url => {
      if (!url || !/^(file|content):/i.test(url)) return;
      const r = await plug('Filesystem').readFile({ path: url });
      const bin = atob(r.data); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
      const nm = decodeURIComponent(url.split('/').pop().split('?')[0] || 'file');
      incomingFiles([new File([u], nm, { type: mimeOf(nm) })]);
    };
    app.addListener('appUrlOpen', e => take(e && e.url).catch(fail));
    app.getLaunchUrl && app.getLaunchUrl().then(r => r && take(r.url)).catch(() => { });
  }
}
// Offline: the web version keeps a copy of itself on the device after the first visit
if (PLATFORM === 'web' && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) navigator.serviceWorker.register('sw.js').catch(e => console.warn('offline copy', e));
// ---------- core helpers ----------
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
// BUILD is set in index.html by build.sh: 'store' = everything packed inside the app (vendor/),
// 'preview' = the private claude.ai preview, which loads the same libraries from jsDelivr.
const BUILD = window.UD_BUILD || 'store';
const IS_PREVIEW = BUILD === 'preview';
const LIB_BASE = IS_PREVIEW ? 'https://cdn.jsdelivr.net/npm/' : new URL('vendor/', document.baseURI).href;
const LIBS = {
  pdfjs: ['pdfjs-dist@3.11.174/legacy/build/pdf.min.js', 'pdfjs-dist@3.11.174/legacy/build/pdf.worker.min.js'],
  pdflib: ['pdf-lib@1.17.1/dist/pdf-lib.min.js'],
  mammoth: ['mammoth@1.8.0/mammoth.browser.min.js'],
  docx: ['docx@9.5.1/dist/index.iife.js'],
  pdfmake: ['pdfmake@0.2.20/build/pdfmake.min.js', 'pdfmake@0.2.20/build/vfs_fonts.js', 'html-to-pdfmake@2.5.30/browser.js'],
  // Spreadsheets: SheetJS 0.20.3 (Apache 2.0, the maintained release with the security fixes). The store
  // build packs it inside (see vendor-fetch.sh). The preview loads the same 0.20.3 build from jsDelivr,
  // where it is republished on npm as @e965/xlsx.
  xlsx: [IS_PREVIEW ? '@e965/xlsx@0.20.3/dist/xlsx.full.min.js' : 'xlsx@0.20.3/dist/xlsx.full.min.js'],
  zip: ['jszip@3.10.1/dist/jszip.min.js'],
  purify: ['dompurify@3.5.0/dist/purify.min.js'],
  tess: ['tesseract.js@5.1.1/dist/tesseract.min.js'],
  three: ['three@0.149.0/build/three.min.js']
};
const loaded = {};
function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = LIB_BASE + src;
    s.onload = res;
    s.onerror = () => rej(new Error('A part of the app could not load (' + src.split('@')[0] + '). Close the app and open it again.'));
    document.head.appendChild(s);
  });
}
function need(...names) {
  return Promise.all(names.map(n => loaded[n] || (loaded[n] = (async () => { for (const f of LIBS[n]) await loadScript(f); })().catch(e => { delete loaded[n]; throw e; }))));
}
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(0) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
const baseName = n => String(n || 'file').replace(/\.[^.]+$/, '');
const extOf = n => (String(n || '').split('.').pop() || '').toLowerCase();
const todayStr = () => { const d = new Date(); return d.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }); };

// ---------- smart suggestions: the obvious next step for this file, one tap away ----------
function smart(icon, title, sub, acts = []) {
  const s = $('#smart');
  s.innerHTML = `<span class="ib">${icon}</span><span class="tx"><b>${esc(title)}</b><span>${esc(sub)}</span></span><span class="acts">${acts.map((a, i) => `<button class="btn ${i ? 'sm' : 'pri sm'}" data-i="${i}">${esc(a[0])}</button>`).join('')}</span><button class="x" aria-label="Hide this tip">×</button>`;
  s.querySelectorAll('[data-i]').forEach(b => b.onclick = () => { s.hidden = true; Promise.resolve(acts[+b.dataset.i][1]()).catch(fail); });
  s.querySelector('.x').onclick = () => { s.hidden = true; };
  s.hidden = false;
}

// ---------- UI bits ----------
let toastT;
function toast(msg, ms = 3200) {
  let t = $('.toast');
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); document.body.appendChild(t); }
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastT); toastT = setTimeout(() => { t.hidden = true; }, ms);
}
function busy(msg) {
  const b = document.createElement('div');
  b.className = 'busy';
  b.innerHTML = '<div><span class="spin"></span><span class="m"></span></div>';
  b.querySelector('.m').textContent = msg || 'Working…';
  document.body.appendChild(b);
  return { set: m => { b.querySelector('.m').textContent = m; }, done: () => b.remove() };
}
// dialog({title, text, html, node, acts:[{label,pri,value,danger}]}) -> value
function dialog(o) {
  return new Promise(resolve => {
    const s = document.createElement('div');
    s.className = 'scrim';
    const d = document.createElement('div');
    d.className = 'dlg'; d.setAttribute('role', 'dialog'); d.setAttribute('aria-modal', 'true');
    const h = document.createElement('h2'); h.textContent = o.title || ''; d.appendChild(h);
    if (o.text) { const p = document.createElement('p'); p.textContent = o.text; d.appendChild(p); }
    if (o.html) { const w = document.createElement('div'); w.innerHTML = o.html; d.appendChild(w); }
    if (o.node) d.appendChild(o.node);
    const a = document.createElement('div'); a.className = 'acts';
    const close = v => { s.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    (o.acts || [{ label: 'OK', pri: 1, value: true }]).forEach(x => {
      const b = document.createElement('button');
      b.className = 'btn' + (x.pri ? ' pri' : '');
      b.textContent = x.label;
      b.onclick = async () => {
        if (x.run) { const r = await x.run(d); if (r === false) return; }
        close(x.value !== undefined ? x.value : x.label);
      };
      a.appendChild(b);
    });
    d.appendChild(a);
    s.appendChild(d);
    const onKey = e => { if (e.key === 'Escape' && o.cancel !== false) close(null); };
    document.addEventListener('keydown', onKey);
    s.addEventListener('click', e => { if (e.target === s && o.cancel !== false) close(null); });
    $('#layer').appendChild(s);
    o.onOpen && o.onOpen(d);
    const f = d.querySelector('input,select,textarea') || a.querySelector('.pri');
    f && f.focus();
  });
}
function fail(e) {
  console.error(e);
  if (e && e.heic) return dialog({ title: 'This photo can’t open here', text: e.message, acts: [{ label: 'OK', pri: 1 }] });
  dialog({ title: 'That didn’t work', text: (e && e.message) || String(e), acts: [{ label: 'OK', pri: 1 }] });
}

// ---------- views ----------
const VIEWS = ['home', 'word', 'pdf', 'org', 'photo', 'sheet', 'list', 'model'];
let curView = 'home';
let leaveGuard = null;
function show(v, docName) {
  VIEWS.forEach(x => { $('#v-' + x).hidden = x !== v; });
  curView = v;
  $('#homeBtn').hidden = v === 'home';
  $('#topOpen').hidden = v === 'home';
  $('#smart').hidden = true;
  $('#docname').textContent = docName ? '· ' + docName : '';
  try { fxView(v); } catch (e) { }
  window.scrollTo(0, 0);
}
async function goHome() {
  if (leaveGuard && !(await leaveGuard())) return;
  leaveGuard = null;
  show('home');
  refreshResume();
}

// ---------- files & images ----------
const readBuf = f => f.arrayBuffer();
const isHeic = f => /^(heic|heif)$/.test(extOf(f.name)) || /image\/hei[cf]/.test(f.type || '');
const isImg = f => isHeic(f) || /^image\//.test(f.type || '') || /^(jpe?g|png|gif|webp|bmp|svg|avif|tiff?)$/.test(extOf(f.name));
function decodeBlob(blob) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { setTimeout(() => URL.revokeObjectURL(url), 60000); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('This picture could not be opened.')); };
    img.src = url;
  });
}
// HEIC/HEIF ("iPhone photos"): opened only with the device's own picture reader. No HEIC decoder is
// shipped inside the app (licence and patent reasons). Where the device can't read them, explain why.
class HeicUnsupported extends Error { constructor() { super(HEIC_HELP); this.heic = true; } }
const HEIC_HELP = 'This device can’t open HEIC photos. Open it on the phone that took it, or set that phone to save photos as JPG (on iPhone: Settings > Camera > Formats > Most Compatible). On a Windows computer, Microsoft’s HEIF and HEVC add-ons from the Microsoft Store may let it open.';
async function heicToBlob(file, type = 'image/jpeg', q = 0.92) {
  const img = await toDrawable(file);
  return canvasBlob(drawToCanvas(img, 0, type === 'image/jpeg' ? '#fff' : null), type, q);
}
// returns an <img> ready to draw
async function toDrawable(file) {
  if (isHeic(file)) {
    try { return await decodeBlob(file); } catch (e) { throw new HeicUnsupported(); }
  }
  if (extOf(file.name) === 'svg' || file.type === 'image/svg+xml') {
    const txt = await file.text();
    const blob = new Blob([txt], { type: 'image/svg+xml' });
    const img = await decodeBlob(blob);
    if (!img.naturalWidth) { img.width = 1024; img.height = 1024; }
    return img;
  }
  return decodeBlob(file);
}
const natW = i => i.naturalWidth || i.width || 1024;
const natH = i => i.naturalHeight || i.height || 1024;
function drawToCanvas(img, maxSide = 0, bg) {
  let w = natW(img), h = natH(img);
  if (maxSide && Math.max(w, h) > maxSide) { const k = maxSide / Math.max(w, h); w = Math.round(w * k); h = Math.round(h * k); }
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d');
  if (bg) { x.fillStyle = bg; x.fillRect(0, 0, w, h); }
  x.drawImage(img, 0, 0, w, h);
  return c;
}
const canvasBlob = (c, type = 'image/jpeg', q = 0.9) => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Could not make the picture.')), type, q));
function copyCanvas(src) { const c = document.createElement('canvas'); c.width = src.width; c.height = src.height; c.getContext('2d').drawImage(src, 0, 0); return c; }
const blobToDataURL = b => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });

function pickFiles(input, { multiple = false, accept } = {}) {
  return new Promise(resolve => {
    const el = $(input);
    if (accept !== undefined) el.accept = accept;
    el.multiple = multiple;
    el.value = '';
    el.onchange = () => resolve([...el.files]);
    el.click();
  });
}

// ---------- reading text from pictures: always on this device, nothing is uploaded ----------
const TESS = { worker: null, starting: null, failed: false };
function tessWorker(onProgress) {
  if (TESS.worker) return Promise.resolve(TESS.worker);
  if (TESS.failed) return Promise.reject(new Error('reader unavailable'));
  if (!TESS.starting) {
    TESS.starting = (async () => {
      await need('tess');
      const w = await Promise.race([
        window.Tesseract.createWorker('eng', 1, {
          workerPath: LIB_BASE + 'tesseract.js@5.1.1/dist/worker.min.js',
          corePath: LIB_BASE + 'tesseract.js-core@5.1.1',
          langPath: LIB_BASE + (IS_PREVIEW ? '@tesseract.js-data/eng/4.0.0_best_int' : '@tesseract.js-data/eng@1.0.0/4.0.0_best_int'),
          logger: m => TESS.onProgress && TESS.onProgress(m),
          errorHandler: () => { }
        }),
        sleep(90000).then(() => { throw new Error('The on-device reader took too long to start.'); })
      ]);
      TESS.worker = w;
      return w;
    })().catch(e => { TESS.starting = null; TESS.failed = true; throw e; });
  }
  TESS.onProgress = onProgress;
  return TESS.starting;
}
async function ocrOnDevice(blobs, b) {
  const w = await tessWorker(m => {
    if (m && m.status && /load|init/i.test(m.status) && b) b.set('Getting the reader ready on this device… ' + Math.round((m.progress || 0) * 100) + '%');
  });
  const texts = [], confs = [];
  for (let i = 0; i < blobs.length; i++) {
    b && b.set(blobs.length > 1 ? `Reading page ${i + 1} of ${blobs.length} on this device…` : 'Reading text on this device…');
    const img = await decodeBlob(blobs[i]);
    const c = drawToCanvas(img, 2400, '#fff');
    const r = await w.recognize(c);
    texts.push(String(r.data.text || '').trim());
    confs.push(r.data.text && r.data.text.trim() ? r.data.confidence : 0);
  }
  const conf = confs.reduce((a, x) => a + x, 0) / Math.max(1, confs.length);
  return { texts, conf };
}
async function liveTextView(blob) {
  const url = URL.createObjectURL(blob);
  const box = document.createElement('div'); box.className = 'livetext';
  box.innerHTML = `<p style="margin:0 0 10px">Many phones and computers can pick words out of a picture themselves: press and hold (or right-click) on the words, drag to select them, then copy. Nothing leaves your device.</p><img alt="Your picture" src="${url}">`;
  await dialog({ title: 'Copy the words yourself', node: box, acts: [{ label: 'Done', pri: 1, value: null }] });
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
// returns an array of texts (one per picture) or null
async function readTextFromImages(blobs) {
  let r = null;
  const b = busy('Reading text on this device…');
  try { r = await ocrOnDevice(blobs, b); }
  catch (e) { console.warn('on-device reader', e); }
  finally { b.done(); }
  const n = blobs.length;
  if (r) {
    const chars = r.texts.join('').replace(/\s/g, '').length;
    if (chars >= 8 && r.conf >= 60) return r.texts;
    const v = await dialog({
      title: chars ? 'Some words came out unclear' : 'No clear words found',
      text: chars ? 'The picture may be blurry, handwritten or at an angle, so some words may be wrong. You can keep what was found and fix it, or try a sharper, straighter photo.' : 'The words couldn’t be made out. The picture may be blurry or handwritten. Try a sharper, straighter photo in good light.',
      acts: [{ label: 'Cancel', value: null }].concat(n === 1 ? [{ label: 'Copy it myself', value: 'live' }] : []).concat(chars ? [{ label: 'Keep what was found', pri: 1, value: 'keep' }] : [])
    });
    if (v === 'keep') return r.texts;
    if (v === 'live') await liveTextView(blobs[0]);
    return null;
  }
  const v = await dialog({
    title: 'The text reader couldn’t start',
    text: IS_PREVIEW ? 'In this preview the text reader can’t load its English file (the preview page blocks it). The store version packs that file inside the app. For now you can copy the words yourself.' : 'The text reader couldn’t start on this device. Close the app, open it again and try once more. You can also copy the words yourself.',
    acts: [{ label: 'Cancel', value: null }].concat(n === 1 ? [{ label: 'Copy it myself', pri: 1, value: 'live' }] : [])
  });
  if (v === 'live') await liveTextView(blobs[0]);
  return null;
}
function docNameFrom(t) {
  const first = String(t).split('\n').map(x => x.trim()).find(x => x) || '';
  const n = first.replace(/[\\/:*?"<>|#%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 48).trim();
  return n && n.length >= 3 ? n : 'Text from picture';
}
// turns read text into document HTML: a short first line becomes the title
function textToDocHtml(t) {
  const paras = String(t).replace(/\r/g, '').split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  if (!paras.length) return '<p><br></p>';
  const first = paras[0].split('\n');
  let head = '';
  if (first[0].length <= 70) { head = '<h1>' + esc(first[0]) + '</h1>'; first.shift(); if (first.length) paras[0] = first.join('\n'); else paras.shift(); }
  return head + paras.map(p => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>').join('');
}
async function picHtml(blob) {
  const img = await decodeBlob(blob);
  const c = drawToCanvas(img, 1400, '#fff');
  const url = await new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; canvasBlob(c, 'image/jpeg', 0.85).then(bl => r.readAsDataURL(bl), rej); });
  return '<p><img alt="Picture" src="' + url + '"></p>';
}
// pics: the pictures the text came from (optional), offered to put in the doc too
async function showTextResult(texts, title, pics) {
  const box = document.createElement('div'); box.className = 'txres';
  box.innerHTML = `<p class="muted" style="margin:0 0 8px">Fix any word below if you like, then save it as a file.</p>
    <label class="fld">File name <input type="text" class="txname" autocomplete="off"></label>
    <textarea aria-label="Text found"></textarea>` + (pics && pics.length ? `<label class="chk"><input type="checkbox" class="txpic"> Put the ${pics.length > 1 ? 'pictures' : 'picture'} in the file too</label>` : '');
  const ta = box.querySelector('textarea'), nm = box.querySelector('.txname'), pc = box.querySelector('.txpic');
  ta.value = texts.join('\n\n');
  nm.value = docNameFrom(ta.value);
  const v = await dialog({
    title: title || 'Text found on this device', node: box,
    acts: [
      { label: 'Copy', value: null, run: async () => { try { await navigator.clipboard.writeText(ta.value); toast('Copied'); } catch (e) { ta.select(); toast('Select the text and copy it'); } return false; } },
      { label: 'Edit first', value: 'edit' },
      { label: 'Save PDF', value: 'pdf' },
      { label: 'Save DOCX', pri: 1, value: 'docx' }]
  });
  if (!v) return;
  let html = textToDocHtml(ta.value);
  if (pc && pc.checked) {
    const b = busy('Adding the picture…');
    try { let ph = ''; for (const p of pics) ph += await picHtml(p); html = ph + html; } catch (e) { console.warn(e); toast('Couldn’t add the picture, so the file has the words only.'); } finally { b.done(); }
  }
  leaveGuard = null;
  await openWord(html, (nm.value.trim() || 'Text from picture').replace(/\.(docx|pdf)$/i, '') + '.docx', true);
  if (v === 'docx') await saveDocx();
  else if (v === 'pdf') await saveWordPdf();
  else toast('Here’s your text as a document. Save it as DOCX or PDF at the top.');
}
const textToHtml = t => String(t).split(/\n{2,}/).map(p => '<p>' + esc(p).replace(/\n/g, '<br>') + '</p>').join('') || '<p><br></p>';
// ---------- printing ----------
// Print asks for a paper size (regular paper, a label size, or custom), fits the document to it, then opens
// the device's own print menu. Label printers that only print from their maker's app get "Share to an app".
const PRINT_ICO = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M7 9V3h10v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M7 14h10v7H7z"/></svg>';
const SHARE_ICO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3M8 7l4-4 4 4"/><path d="M6 11H5v10h14V11h-1"/></svg>';
const FOLDER_ICO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h7l2 2h9v11H3z"/></svg>';
const PAGE_ICO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M6 2.5h9l4 4v15H6z"/><path d="M15 2.5v4h4M9 11h7M9 14h7M9 17h5"/></svg>';
const LABEL_ICO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="2.5" width="14" height="19" rx="2"/><path d="M8 7h8M8 10h5M8 15v3M10 15v3M12.5 15v3M15 15v3"/></svg>';
const isPhone = () => /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '') || (navigator.maxTouchPoints > 1 && /Mac/.test(navigator.userAgent || ''));
const PP = (() => { const d = { size: 'asis', cw: 4, ch: 6, lbl: '4x6' }; try { return Object.assign(d, JSON.parse(localStorage.getItem('ud-print') || '{}')); } catch (e) { return d; } })();
const savePP = () => { try { localStorage.setItem('ud-print', JSON.stringify({ size: PP.size, cw: PP.cw, ch: PP.ch, lbl: PP.lbl })); } catch (e) { } };

// Common label sizes, no brand names. Width x height in inches.
const LABELS = [
  ['4x6', '4 × 6 in shipping label', 4, 6], ['4.12x5.9', '4.12 × 5.90 in shipping label', 4.12, 5.9], ['4x8', '4 × 8 in shipping label', 4, 8], ['a6', 'A6 shipping label (105 × 148 mm)', 105 / 25.4, 148 / 25.4],
  ['4x3', '4 × 3 in label', 4, 3], ['3x2', '3 × 2 in label', 3, 2], ['2.25x1.25', '2.25 × 1.25 in label', 2.25, 1.25], ['2x1', '2 × 1 in label', 2, 1]
];
const labelBy = k => LABELS.find(l => l[0] === k) || LABELS[0];
async function pdfDocFrom(bytes) { await need('pdfjs'); return window.pdfjsLib.getDocument({ data: bytes.slice(0), isEvalSupported: false }).promise; }
async function renderPdfPage(doc, n, maxW) {
  const pg = await doc.getPage(n);
  const v1 = pg.getViewport({ scale: 1 });
  const vp = pg.getViewport({ scale: maxW / v1.width });
  const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  await pg.render({ canvasContext: x, viewport: vp }).promise;
  return c;
}
// Finds the label on a page: the biggest block of ink, preferring a 4x6 shape. Returns fractions of the page.
function findLabel(c) {
  const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
  const cs = Math.max(2, Math.round(Math.min(W, H) / 85)), gw = Math.ceil(W / cs), gh = Math.ceil(H / cs);
  const g = new Uint8Array(gw * gh);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; if (d[i] + d[i + 1] + d[i + 2] < 540) g[((y / cs) | 0) * gw + ((x / cs) | 0)] = 1; }
  const m = g; // cells of ink; touching cells (corners too) make one block
  const seen = new Uint8Array(gw * gh); let best = null, bestScore = 0, inkMinX = gw, inkMinY = gh, inkMaxX = -1, inkMaxY = -1;
  for (let s = 0; s < gw * gh; s++) {
    if (!m[s] || seen[s]) continue;
    let x0 = gw, y0 = gh, x1 = -1, y1 = -1; const q = [s]; seen[s] = 1;
    while (q.length) {
      const k = q.pop(), x = k % gw, y = (k / gw) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (const n of [k - 1, k + 1, k - gw, k + gw, k - gw - 1, k - gw + 1, k + gw - 1, k + gw + 1]) if (n >= 0 && n < gw * gh && !seen[n] && m[n] && Math.abs((n % gw) - x) <= 1) { seen[n] = 1; q.push(n); }
    }
    inkMinX = Math.min(inkMinX, x0); inkMinY = Math.min(inkMinY, y0); inkMaxX = Math.max(inkMaxX, x1); inkMaxY = Math.max(inkMaxY, y1);
    const w = x1 - x0 + 1, h = y1 - y0 + 1, area = w * h;
    if (area < gw * gh * 0.02) continue;
    const r = Math.max(w, h) / Math.min(w, h), score = area / (1 + 2 * Math.abs(Math.log(r / 1.5)));
    if (score > bestScore) { bestScore = score; best = { x0, y0, x1, y1 }; }
  }
  if (!best) { if (inkMaxX < 0) return { x: 0, y: 0, w: 1, h: 1 }; best = { x0: inkMinX, y0: inkMinY, x1: inkMaxX, y1: inkMaxY }; }
  const fx = v => Math.max(0, Math.min(1, v));
  const x = fx(best.x0 / gw), y = fx(best.y0 / gh);
  return { x, y, w: fx((best.x1 + 1) / gw) - x, h: fx((best.y1 + 1) / gh) - y };
}
// Puts the chosen part of each page onto a page of W x H points, turned to fit and centred. Stays sharp (no pictures).
async function fitToSize(bytes, sel) {
  await need('pdflib');
  const L = window.PDFLib;
  const src = await L.PDFDocument.load(bytes, { ignoreEncryption: true });
  const out = await L.PDFDocument.create();
  for (const n of sel.pages) {
    const sp = src.getPage(n - 1);
    const rot = (((sp.getRotation().angle || 0) % 360) + 360) % 360;
    const cb = sp.getCropBox ? sp.getCropBox() : sp.getMediaBox();
    const { x, y, w, h } = sel.crop;
    const u = rot === 90 ? { x: y, y: 1 - x - w, w: h, h: w } : rot === 180 ? { x: 1 - x - w, y: 1 - y - h, w, h } : rot === 270 ? { x: 1 - y - h, y: x, w: h, h: w } : { x, y, w, h };
    const left = cb.x + u.x * cb.width, right = left + u.w * cb.width, top = cb.y + cb.height - u.y * cb.height, bottom = top - u.h * cb.height;
    const emb = await out.embedPage(sp, { left, bottom, right, top });
    const ew = right - left, eh = top - bottom;
    let ang = (360 - rot) % 360;
    const vw = rot % 180 ? eh : ew, vh = rot % 180 ? ew : eh;
    if (Math.abs(vw - vh) > 1 && (vw > vh) !== (sel.W > sel.H)) ang = (ang + 90) % 360;
    const turned = ang % 180 !== 0, bw = turned ? eh : ew, bh = turned ? ew : eh;
    const mg = sel.margin || 0, k = Math.min((sel.W - 2 * mg) / bw, (sel.H - 2 * mg) / bh);
    const sw = ew * k, sh = eh * k, t = ang * Math.PI / 180, co = Math.round(Math.cos(t)), si = Math.round(Math.sin(t));
    const pts = [[0, 0], [sw * co, sw * si], [-sh * si, sh * co], [sw * co - sh * si, sw * si + sh * co]];
    const minX = Math.min(...pts.map(p => p[0])), minY = Math.min(...pts.map(p => p[1]));
    out.addPage([sel.W, sel.H]).drawPage(emb, { x: (sel.W - bw * k) / 2 - minX, y: (sel.H - bh * k) / 2 - minY, width: sw, height: sh, rotate: L.degrees(ang) });
  }
  return out.save();
}

// A shipping label: carrier words on page 1, or a small page with an address-like number.
async function looksLikeLabel(doc) {
  try {
    if (!doc) return false;
    const pg = await doc.getPage(1), v = pg.getViewport({ scale: 1 });
    const txt = (await pg.getTextContent()).items.map(i => i.str).join(' ');
    const small = Math.max(v.width, v.height) / 72 <= 7.5;
    return /\b(USPS|UPS|FedEx|DHL|tracking #?|ship to|priority mail|ground advantage|first[- ]class|postage)\b/i.test(txt) || (small && txt.length < 1500 && /\b\d{5}(-\d{4})?\b/.test(txt));
  } catch (e) { return false; }
}
// The size picker, with a box to crop a label out of a bigger page. Returns the choice, or null.
async function printSizeDialog(bytes, name, opts = {}) {
  let doc = null; try { doc = await pdfDocFrom(bytes); } catch (e) { }
  const total = doc ? doc.numPages : 1;
  let v = { width: 612, height: 792 };
  try { if (doc) v = (await doc.getPage(1)).getViewport({ scale: 1 }); } catch (e) { }
  const inW = v.width / 72, inH = v.height / 72, small = Math.max(inW, inH) <= 7.5;
  const st = { size: opts.size || (PP.size === 'label' ? 'asis' : PP.size) || 'asis', page: 1, all: false, crop: null, canvas: null };
  if (st.size === '4x6') { st.size = 'label'; if (opts.size) PP.lbl = '4x6'; }
  if (!opts.size && st.size === 'asis' && (/label|shipping|postage|usps|ups|fedex/i.test(name || '') || await looksLikeLabel(doc))) st.size = 'label';
  const box = document.createElement('div'); box.className = 'psize';
  box.innerHTML = `<div class="seg" role="radiogroup" aria-label="Paper size">
<button type="button" role="radio" data-s="asis"><span class="segico">${PAGE_ICO}</span><b>Regular paper</b><small>Letter or A4, as it is</small></button>
<button type="button" role="radio" data-s="label"><span class="segico">${LABEL_ICO}</span><b>Label</b><small>Label printers</small></button>
<button type="button" role="radio" data-s="custom"><span class="segico">${LABEL_ICO.replace('width="14" height="19"', 'width="16" height="14"').replace('y="2.5"', 'y="5"')}</span><b>Custom</b><small>Any size</small></button></div>
<label class="plbl">Label size <select class="field">${LABELS.map(l => `<option value="${l[0]}">${esc(l[1])}</option>`).join('')}</select></label>
<div class="pcustom"><label>Width (inches)<input class="field" type="number" inputmode="decimal" step="0.01" min="1" max="17" data-c="cw"></label><label>Height (inches)<input class="field" type="number" inputmode="decimal" step="0.01" min="1" max="17" data-c="ch"></label></div>
<div class="pcropwrap"><p class="hint pchint"></p><div class="pcrop"><canvas></canvas><div class="pbox"><i data-h="tl"></i><i data-h="tr"></i><i data-h="bl"></i><i data-h="br"></i></div></div>
<div class="pcrow"><button type="button" class="btn sm" data-a="find">Find the label</button><button type="button" class="btn sm" data-a="whole">Whole page</button><span class="pnav"><button type="button" class="btn sm" data-a="prev" aria-label="Previous page">‹</button><span class="pn"></span><button type="button" class="btn sm" data-a="next" aria-label="Next page">›</button></span></div>
<label class="chk pall"><input type="checkbox"> Use this box on every page</label></div>`;
  const q = s => box.querySelector(s), wrap = q('.pcrop'), pb = q('.pbox'), cv = q('.pcrop canvas');
  const ls = q('.plbl select'); ls.value = labelBy(PP.lbl)[0]; ls.onchange = () => { PP.lbl = ls.value; };
  box.querySelectorAll('[data-c]').forEach(i => { i.value = PP[i.dataset.c]; i.oninput = () => { const n = parseFloat(i.value); if (n >= 1 && n <= 17) PP[i.dataset.c] = n; }; });
  const placeBox = () => { const c = st.crop; Object.assign(pb.style, { left: c.x * 100 + '%', top: c.y * 100 + '%', width: c.w * 100 + '%', height: c.h * 100 + '%' }); };
  const showPage = async (auto) => {
    if (!doc) return;
    q('.pn').textContent = `Page ${st.page} of ${total}`;
    q('.pnav').hidden = total < 2; q('.pall').hidden = total < 2;
    try { st.canvas = await renderPdfPage(doc, st.page, 640); } catch (e) { st.canvas = null; }
    if (!st.canvas) return;
    cv.width = st.canvas.width; cv.height = st.canvas.height; cv.getContext('2d').drawImage(st.canvas, 0, 0);
    if (auto || !st.crop) st.crop = small ? { x: 0, y: 0, w: 1, h: 1 } : findLabel(st.canvas);
    placeBox();
  };
  const draw = () => {
    box.querySelectorAll('[data-s]').forEach(b => { const on = b.dataset.s === st.size; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    q('.pcustom').hidden = st.size !== 'custom';
    q('.plbl').hidden = st.size !== 'label';
    q('.pcropwrap').hidden = st.size === 'asis' || !doc;
    q('.pchint').textContent = small ? 'The whole page fits as it is. Drag the box or its corners if you only want part of it.' : 'I boxed the label for you. Drag the box or its corners if it needs fixing.';
    if (st.size !== 'asis' && doc && !st.canvas) showPage(true);
  };
  box.querySelectorAll('[data-s]').forEach(b => b.onclick = () => { st.size = b.dataset.s; draw(); });
  q('[data-a=find]').onclick = () => { if (st.canvas) { st.crop = findLabel(st.canvas); placeBox(); } };
  q('[data-a=whole]').onclick = () => { st.crop = { x: 0, y: 0, w: 1, h: 1 }; placeBox(); };
  q('[data-a=prev]').onclick = () => { if (st.page > 1) { st.page--; showPage(!q('.pall input').checked); } };
  q('[data-a=next]').onclick = () => { if (st.page < total) { st.page++; showPage(!q('.pall input').checked); } };
  // drag the box (move) or a corner (resize)
  pb.addEventListener('pointerdown', e => {
    e.preventDefault();
    const r = wrap.getBoundingClientRect(), h = e.target.dataset.h, c0 = { ...st.crop }, sx = e.clientX, sy = e.clientY, MIN = 0.05;
    pb.setPointerCapture && pb.setPointerCapture(e.pointerId);
    const mv = ev => {
      const dx = (ev.clientX - sx) / r.width, dy = (ev.clientY - sy) / r.height; let { x, y, w, h: hh } = c0;
      if (!h) { x = Math.max(0, Math.min(1 - w, x + dx)); y = Math.max(0, Math.min(1 - hh, y + dy)); }
      else {
        if (h.includes('l')) { const nx = Math.max(0, Math.min(x + w - MIN, x + dx)); w += x - nx; x = nx; } else w = Math.max(MIN, Math.min(1 - x, w + dx));
        if (h.includes('t')) { const ny = Math.max(0, Math.min(y + hh - MIN, y + dy)); hh += y - ny; y = ny; } else hh = Math.max(MIN, Math.min(1 - y, hh + dy));
      }
      st.crop = { x, y, w, h: hh }; placeBox();
    };
    const up = () => { pb.removeEventListener('pointermove', mv); pb.removeEventListener('pointerup', up); pb.removeEventListener('pointercancel', up); };
    pb.addEventListener('pointermove', mv); pb.addEventListener('pointerup', up); pb.addEventListener('pointercancel', up);
  });
  draw();
  const go = await dialog({ title: 'Print', node: box, acts: [{ label: 'Cancel', value: null }, { label: 'Next', pri: 1, value: true }] });
  if (!go) return null;
  PP.size = st.size; savePP();
  if (st.size === 'asis') return { size: 'asis' };
  const L0 = labelBy(PP.lbl), iw = st.size === 'label' ? L0[2] : PP.cw, ih = st.size === 'label' ? L0[3] : PP.ch;
  const crop = st.crop || { x: 0, y: 0, w: 1, h: 1 };
  const pages = st.size !== 'asis' && total > 1 && q('.pall input').checked ? Array.from({ length: total }, (_, i) => i + 1) : [st.page];
  return { size: st.size, W: iw * 72, H: ih * 72, crop, pages, margin: 0, tag: st.size === 'label' ? (L0[0] === 'a6' ? 'A6 label' : L0[0] + ' label') : `${+iw.toFixed(2)}x${+ih.toFixed(2)}` };
}

// Preview only: the claude.ai page can't open the print menu, so it saves the PDF and shows the taps.
function printStepsHtml(file, phone, label) {
  const f = esc(file);
  const steps = phone
    ? [[FOLDER_ICO, 'Open your <b>Files</b> app and find <b>' + f + '</b> in Downloads.'], ['<span class="pfile">PDF</span>', 'Tap it to open it.'],
    label ? [SHARE_ICO, 'Tap <b>Share</b>, then <b>Print</b> (or pick your label printer’s own app).'] : [SHARE_ICO, 'Tap <b>Share</b>, then <b>Print</b>, pick your printer and print.']]
    : [[FOLDER_ICO, 'Open your <b>Downloads</b> folder.'], ['<span class="pfile">PDF</span>', 'Open <b>' + f + '</b>.'],
    label ? [PRINT_ICO, 'Print it, pick your label printer, set the paper to the label size and the scale to <b>100%</b>.'] : [PRINT_ICO, 'Print it from your PDF viewer.']];
  return '<ol class="psteps">' + steps.map((x, i) => `<li><span class="pnum">${i + 1}</span><span class="pico">${x[0]}</span><span>${x[1]}</span></li>`).join('') + '</ol>';
}
async function printFlow(name, makeBlob, opts = {}) {
  const b = busy('Getting it ready to print…');
  let blob;
  try { blob = await makeBlob(); } finally { b.done(); }
  if (!blob) return;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const pick = await printSizeDialog(bytes, name, opts);
  if (!pick) return;
  let out = bytes;
  if (pick.W) { const b2 = busy('Fitting it to the page…'); try { out = await fitToSize(bytes, pick); } finally { b2.done(); } }
  const file = baseName(name || 'Document') + (pick.W ? ` (${pick.tag})` : ' (print)') + '.pdf';
  const label = pick.size === 'label';
  if (PLATFORM === 'preview') {
    const ok = await saveFile(file, new Blob([out], { type: 'application/pdf' }));
    if (!ok) return;
    let phone = isPhone();
    const box = document.createElement('div');
    const draw = () => { box.innerHTML = `<p style="margin:0 0 10px">This preview can’t open the print menu (the store version does), so it saved a print-ready PDF. Print it in three steps:</p>` + printStepsHtml(file, phone, label) + `<button class="linkbtn" type="button">Show the steps for ${phone ? 'a computer' : 'a phone'}</button>`; box.querySelector('.linkbtn').onclick = () => { phone = !phone; draw(); }; };
    draw();
    await dialog({ title: 'Ready to print', node: box, acts: [{ label: 'Done', pri: 1 }] });
    return;
  }
  const sz = pick.W ? (label ? labelBy(PP.lbl)[1] : pick.tag.replace('x', ' × ') + ' in') : '';
  const box = document.createElement('div');
  box.innerHTML = `<p style="margin:0 0 10px">${pick.W ? 'Sized for ' + esc(sz) + '. ' : ''}Tap Print to pick your printer.</p>`
    + (label ? `<p class="hint">Label printer not in the list? Many only print from their maker’s app: ${canShareFiles() ? 'tap <b>Share to an app</b> and pick it' : 'tap <b>Save PDF</b>, then open the PDF in that app'}. On a computer, choose the label size and set the scale to 100%.</p>` : '');
  const pdf = new Blob([out], { type: 'application/pdf' });
  // Web: get the pages ready first, so tapping Print opens the print box at once.
  let job = null;
  if (PLATFORM === 'web') {
    try { job = await preparePrint(out, { dpi: label ? 300 : undefined }); }
    catch (e) { job = null; }
  }
  const acts = [{ label: 'Save PDF', value: 'save' }];
  if (canShareFiles()) acts.push({ label: 'Share to an app', value: 'share', run: () => { shareFile(file, pdf).catch(fail); } });
  // Safari on a Mac can split a label across two labels when it prints a web page. Opening the exact-size PDF in
  // its own tab and printing that (Command+P) goes through the Mac's own PDF printing, which keeps one page on one label.
  const macSafari = PLATFORM === 'web' && !isPhone() && /Macintosh/.test(navigator.userAgent || '') && /Safari/.test(navigator.userAgent || '') && !/Chrome|Chromium|CriOS|Edg|Firefox|OPR/.test(navigator.userAgent || '');
  const openPdf = { label: pick.W ? 'Open label to print' : 'Open PDF to print', value: 'open', pri: macSafari ? 1 : 0, run: () => {
    const u = URL.createObjectURL(pdf); const w = window.open(u, '_blank');
    if (!w) { URL.revokeObjectURL(u); saveFile(file, pdf).catch(fail); return; }
    setTimeout(() => URL.revokeObjectURL(u), 600000);
  } };
  if (PLATFORM === 'web' && !isPhone()) acts.push(openPdf);
  if (PLATFORM === 'web' && !isPhone() && macSafari) box.insertAdjacentHTML('beforeend', `<p class="hint">On a Mac with Safari: tap <b>Open ${pick.W ? 'label' : 'PDF'} to print</b>. In the new tab press <b>Command + P</b>, pick your printer${pick.W ? ', set Paper Size to ' + (pick.W / 72).toFixed(2) + ' × ' + (pick.H / 72).toFixed(2) + ' in' : ''} and Scale to <b>100%</b>, then Print.</p>`);
  if (PLATFORM !== 'web' || job) acts.push({ label: 'Print', pri: macSafari ? 0 : 1, value: 'print', run: () => { if (job) job.go(); } });
  else box.insertAdjacentHTML('beforeend', '<p class="hint">This browser couldn’t get the pages ready to print. Tap <b>Save PDF</b> and print the PDF instead.</p>');
  const v = await dialog({ title: 'Ready to print', node: box, acts });
  if (v !== 'print' && job) job.clean();
  if (v === 'print' && !job) return printPdfBytes(file, out, { dpi: label ? 300 : undefined });
  if (v === 'save') return saveFile(file, pdf);
}
// ---------- Word editor ----------
const ed = $('#editor');
let wordName = 'Document.docx';
let lastRange = null;
const SVG = {
  ul: '<svg viewBox="0 0 24 24"><circle cx="5" cy="7" r="1.2"/><circle cx="5" cy="12" r="1.2"/><circle cx="5" cy="17" r="1.2"/><path d="M9 7h11M9 12h11M9 17h11"/></svg>',
  ol: '<svg viewBox="0 0 24 24"><path d="M4 6h2v4M4 10h3M4 14h3l-3 4h3M10 7h10M10 12h10M10 17h10"/></svg>',
  al: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 10h10M4 14h16M4 18h10"/></svg>',
  ac: '<svg viewBox="0 0 24 24"><path d="M4 6h16M7 10h10M4 14h16M7 18h10"/></svg>',
  ar: '<svg viewBox="0 0 24 24"><path d="M4 6h16M10 10h10M4 14h16M10 18h10"/></svg>',
  undo: '<svg viewBox="0 0 24 24"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/></svg>',
  redo: '<svg viewBox="0 0 24 24"><path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 000 12h3"/></svg>',
  img: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 17l-5-5-9 8"/></svg>',
  tbl: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="1"/><path d="M3 10h18M3 15h18M9 4v16M15 4v16"/></svg>'
};
$('#wordBar').innerHTML = `
<button class="btn pri sm" data-w="savedocx">Save DOCX</button>
<button class="btn sm" data-w="savepdf">Save PDF</button>
<button class="btn sm" data-w="print">${PRINT_ICO} Print</button>
<button class="btn sm" data-w="rename">Rename</button>
<span class="sep"></span>
<button class="tool" data-c="undo" title="Undo" aria-label="Undo">${SVG.undo}</button>
<button class="tool" data-c="redo" title="Redo" aria-label="Redo">${SVG.redo}</button>
<span class="sep"></span>
<select class="tool" id="wStyle" aria-label="Paragraph style"><option value="p">Normal text</option><option value="h1">Title</option><option value="h2">Heading</option><option value="h3">Subheading</option></select>
<select class="tool" id="wSize" aria-label="Text size"><option value="">Size</option>${[9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 36, 48].map(n => `<option value="${n}">${n}</option>`).join('')}</select>
<select class="tool" id="wFont" aria-label="Font"><option value="">Font</option><option>Calibri</option><option>Arial</option><option>Georgia</option><option>Times New Roman</option><option>Verdana</option><option>Courier New</option></select>
<button class="tool" data-c="bold" title="Bold" aria-label="Bold"><b>B</b></button>
<button class="tool" data-c="italic" title="Italic" aria-label="Italic"><i>I</i></button>
<button class="tool" data-c="underline" title="Underline" aria-label="Underline"><u>U</u></button>
<button class="tool" data-c="strikeThrough" title="Strikethrough" aria-label="Strikethrough"><s>S</s></button>
<label class="tool" title="Text color">A<input type="color" id="wColor" value="#c00000" aria-label="Text color" style="width:26px;height:26px;border:0;padding:0;background:none"></label>
<label class="tool" title="Highlight">✎<input type="color" id="wHi" value="#fff200" aria-label="Highlight color" style="width:26px;height:26px;border:0;padding:0;background:none"></label>
<span class="sep"></span>
<button class="tool" data-c="insertUnorderedList" title="Bullets" aria-label="Bulleted list">${SVG.ul}</button>
<button class="tool" data-c="insertOrderedList" title="Numbers" aria-label="Numbered list">${SVG.ol}</button>
<button class="tool" data-c="justifyLeft" title="Align left" aria-label="Align left">${SVG.al}</button>
<button class="tool" data-c="justifyCenter" title="Center" aria-label="Center">${SVG.ac}</button>
<button class="tool" data-c="justifyRight" title="Align right" aria-label="Align right">${SVG.ar}</button>
<span class="sep"></span>
<button class="tool" data-w="table" title="Insert table">${SVG.tbl} Table</button>
<button class="tool" data-w="image" title="Insert picture">${SVG.img} Picture</button>
<button class="tool" data-w="pagebreak">Page break</button>
<button class="tool" data-c="removeFormat">Clear format</button>
<button class="tool" data-w="templates">Templates</button>
<button class="tool" data-w="new">New</button>`;

document.addEventListener('selectionchange', () => {
  const s = getSelection();
  if (s.rangeCount && ed.contains(s.getRangeAt(0).commonAncestorContainer)) lastRange = s.getRangeAt(0).cloneRange();
});
function restoreSel() {
  ed.focus();
  if (lastRange) { const s = getSelection(); s.removeAllRanges(); s.addRange(lastRange); }
}
function cmd(c, v = null) {
  restoreSel();
  try { document.execCommand('styleWithCSS', false, true); } catch (e) { }
  document.execCommand(c, false, v);
  saveDraftSoon();
}
// keep the selection when pressing toolbar buttons
$('#wordBar').addEventListener('mousedown', e => { if (e.target.closest('button.tool')) e.preventDefault(); });
$('#wordBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.c) return cmd(b.dataset.c);
  const w = b.dataset.w;
  ({ savedocx: saveDocx, savepdf: saveWordPdf, print: () => printFlow(wordName, () => htmlToPdfBlob(ed)), rename: renameWord, table: insertTable, image: insertImage, pagebreak: () => insertHTML('<hr class="pb"><p><br></p>'), templates: chooseTemplate, new: newWord })[w]?.().catch?.(fail);
});
$('#wStyle').onchange = e => { cmd('formatBlock', '<' + e.target.value + '>'); };
$('#wSize').onchange = e => { const n = e.target.value; if (n) applySpanStyle('font-size', n + 'pt'); e.target.value = ''; };
$('#wFont').onchange = e => { const n = e.target.value; if (n) applySpanStyle('font-family', n); e.target.value = ''; };
$('#wColor').oninput = e => cmd('foreColor', e.target.value);
$('#wHi').oninput = e => { restoreSel(); document.execCommand('styleWithCSS', false, true); if (!document.execCommand('hiliteColor', false, e.target.value)) document.execCommand('backColor', false, e.target.value); saveDraftSoon(); };
function applySpanStyle(prop, val) {
  restoreSel();
  document.execCommand('styleWithCSS', false, false);
  document.execCommand('fontSize', false, '7');
  ed.querySelectorAll('font[size="7"]').forEach(f => {
    const sp = document.createElement('span');
    sp.style.setProperty(prop, val);
    while (f.firstChild) sp.appendChild(f.firstChild);
    f.replaceWith(sp);
  });
  // a plain font-size set by Safari as style="font-size: xxx-large"
  ed.querySelectorAll('span[style*="xxx-large"],span[style*="-webkit-xxx-large"]').forEach(s => { s.style.fontSize = ''; s.style.setProperty(prop, val); });
  saveDraftSoon();
}
function insertHTML(h) { restoreSel(); document.execCommand('insertHTML', false, h); saveDraftSoon(); return Promise.resolve(); }
async function insertTable() {
  insertTable.v = null;
  const v = await dialog({ title: 'Insert a table', html: '<div style="display:flex;gap:12px"><label>Rows <input class="field" id="tr" type="number" min="1" max="60" value="3"></label><label>Columns <input class="field" id="tc" type="number" min="1" max="12" value="3"></label></div>', acts: [{ label: 'Cancel', value: null }, { label: 'Insert', pri: 1, run: d => { d._r = +d.querySelector('#tr').value; d._c = +d.querySelector('#tc').value; insertTable.v = [d._r, d._c]; } }] });
  if (!v || !insertTable.v) return;
  const [r, c] = insertTable.v.map(n => Math.max(1, Math.min(60, n || 1)));
  insertHTML('<table>' + Array.from({ length: r }, () => '<tr>' + '<td><br></td>'.repeat(c) + '</tr>').join('') + '</table><p><br></p>');
}
async function insertImage() {
  const [f] = await pickFiles('#imgIn', { accept: 'image/*,.heic,.heif' });
  if (!f) return;
  const b = busy('Adding picture…');
  try {
    const img = await toDrawable(f);
    const c = drawToCanvas(img, 1600, '#fff');
    const url = c.toDataURL('image/jpeg', 0.88);
    const w = Math.min(624, c.width);
    insertHTML(`<img src="${url}" style="width:${w}px">`);
  } finally { b.done(); }
}
async function renameWord() {
  renameWord.v = null;
  const v = await dialog({ title: 'File name', html: `<input class="field" id="fn" value="${esc(baseName(wordName))}">`, acts: [{ label: 'Cancel', value: null }, { label: 'Save name', pri: 1, run: d => { renameWord.v = d.querySelector('#fn').value.trim(); } }] });
  if (v && renameWord.v) { wordName = renameWord.v.replace(/[\\/:*?"<>|]/g, '-') + '.docx'; show('word', wordName); saveDraftSoon(); }
}
async function newWord() { openWord('<p><br></p>', 'Document.docx'); }

let draftT;
function saveDraftSoon() { clearTimeout(draftT); draftT = setTimeout(saveDraft, 800); }
function saveDraft() {
  try { localStorage.setItem('ud-word', JSON.stringify({ name: wordName, html: ed.innerHTML, t: Date.now() })); } catch (e) { }
}
ed.addEventListener('input', saveDraftSoon);
function refreshResume() {
  let has = false;
  try { const d = JSON.parse(localStorage.getItem('ud-word') || 'null'); has = !!(d && d.html && d.html.replace(/<[^>]+>/g, '').trim()); } catch (e) { }
  $('#recentBox').hidden = !has;
}
$('#resumeBtn').onclick = () => { try { const d = JSON.parse(localStorage.getItem('ud-word')); openWord(d.html, d.name, true); } catch (e) { fail(e); } };

async function cleanHTML(h) {
  try { await need('purify'); return window.DOMPurify.sanitize(h, { FORBID_TAGS: ['style', 'script', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'object', 'embed'], FORBID_ATTR: ['onerror', 'onload'] }); }
  catch (e) { const d = new DOMParser().parseFromString(h, 'text/html'); return textToHtml(d.body.textContent || ''); }
}
async function openWord(html, name, trusted) {
  wordName = name || 'Document.docx';
  ed.innerHTML = trusted ? html : await cleanHTML(html);
  if (!ed.innerHTML.trim()) ed.innerHTML = '<p><br></p>';
  show('word', wordName);
  leaveGuard = null;
  saveDraft();
  ed.focus();
}
async function openDocx(file) {
  const b = busy('Opening document…');
  try {
    await need('mammoth');
    const r = await window.mammoth.convertToHtml({ arrayBuffer: await readBuf(file) });
    await openWord(r.value || '<p><br></p>', file.name);
    toast('Opened. Text, headings, lists, tables and pictures come through; fancy layouts may look simpler.', 5000);
  } finally { b.done(); }
}

// ---------- Word -> .docx ----------
function cssColorHex(c) {
  const m = String(c).match(/rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)(?:[, /]+([\d.]+))?/);
  if (!m) return null;
  if (m[4] !== undefined && +m[4] === 0) return null;
  return [m[1], m[2], m[3]].map(n => Math.round(+n).toString(16).padStart(2, '0')).join('');
}
async function prepImages(root, maxW = 624) {
  const map = new Map();
  for (const img of root.querySelectorAll('img')) {
    try {
      if (!img.complete) await img.decode().catch(() => { });
      const w = natW(img), h = natH(img); if (!w || !h) continue;
      const shownW = Math.min(maxW, img.clientWidth || w), shownH = Math.round(shownW * h / w);
      const jpeg = /^data:image\/jpe?g/.test(img.src);
      const c = drawToCanvas(img, 2000, jpeg ? '#fff' : null);
      const blob = await canvasBlob(c, jpeg ? 'image/jpeg' : 'image/png', 0.88);
      map.set(img, { data: new Uint8Array(await blob.arrayBuffer()), type: jpeg ? 'jpg' : 'png', w: shownW, h: shownH, url: await blobToDataURL(blob) });
    } catch (e) { console.warn('image skipped', e); }
  }
  return map;
}
const BLOCK = /^(P|DIV|H[1-6]|UL|OL|LI|TABLE|BLOCKQUOTE|PRE|HR|SECTION|ARTICLE|HEADER|FOOTER|FIGURE|THEAD|TBODY|TR)$/;
async function buildDocx(root) {
  await need('docx');
  const D = window.docx;
  const imgs = await prepImages(root);
  const base = getComputedStyle(root);
  const baseFont = (base.fontFamily.split(',')[0] || '').replace(/["']/g, '').trim();
  const baseColor = cssColorHex(base.color);
  let listInst = 0;
  const ALIGN = { center: D.AlignmentType.CENTER, right: D.AlignmentType.RIGHT, end: D.AlignmentType.RIGHT, justify: D.AlignmentType.JUSTIFIED };
  const HEAD = { H1: D.HeadingLevel.HEADING_1, H2: D.HeadingLevel.HEADING_2, H3: D.HeadingLevel.HEADING_3, H4: D.HeadingLevel.HEADING_4, H5: D.HeadingLevel.HEADING_5, H6: D.HeadingLevel.HEADING_6 };

  function decoFlags(el) {
    let u = false, s = false, bg = null;
    for (let e = el; e && e !== root; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const dl = cs.textDecorationLine || cs.textDecoration || '';
      if (dl.includes('underline') || e.tagName === 'U') u = true;
      if (dl.includes('line-through') || /^(S|STRIKE|DEL)$/.test(e.tagName)) s = true;
      if (!bg && e.tagName !== 'TD' && e.tagName !== 'TH') { const b = cssColorHex(cs.backgroundColor); if (b) bg = b; }
    }
    return { u, s, bg };
  }
  function runOpts(el, text) {
    const cs = getComputedStyle(el);
    const o = { text };
    if (+cs.fontWeight >= 600 || cs.fontWeight === 'bold') o.bold = true;
    if (cs.fontStyle === 'italic') o.italics = true;
    const f = decoFlags(el);
    if (f.u) o.underline = {};
    if (f.s) o.strike = true;
    if (f.bg) o.shading = { type: D.ShadingType.CLEAR, color: 'auto', fill: f.bg };
    const col = cssColorHex(cs.color); if (col && col !== baseColor) o.color = col;
    const pt = parseFloat(cs.fontSize) * 0.75; if (pt) o.size = Math.round(pt * 2);
    const fam = (cs.fontFamily.split(',')[0] || '').replace(/["']/g, '').trim(); if (fam && fam !== baseFont) o.font = fam;
    if (cs.verticalAlign === 'super') o.superScript = true; else if (cs.verticalAlign === 'sub') o.subScript = true;
    return o;
  }
  function inline(node, runs, pre) {
    for (const n of node.childNodes) {
      if (n.nodeType === 3) {
        let t = n.nodeValue; if (!pre) t = t.replace(/\s+/g, ' ');
        if (t) runs.push(new D.TextRun(runOpts(n.parentElement, t)));
      } else if (n.nodeType === 1) {
        if (n.tagName === 'BR') runs.push(new D.TextRun({ text: '', break: 1 }));
        else if (n.tagName === 'IMG') { const m = imgs.get(n); if (m) runs.push(new D.ImageRun({ type: m.type, data: m.data, transformation: { width: m.w, height: m.h } })); }
        else if (n.tagName === 'A' && /^(https?:|mailto:)/i.test(n.getAttribute('href') || '')) {
          const inner = []; inline(n, inner, pre);
          runs.push(new D.ExternalHyperlink({ link: n.getAttribute('href'), children: inner.length ? inner : [new D.TextRun(n.textContent)] }));
        }
        else if (!BLOCK.test(n.tagName)) inline(n, runs, pre);
      }
    }
  }
  function trimRuns(runs) { return runs; }
  function para(el, extra = {}) {
    const runs = []; inline(el, runs, el.tagName === 'PRE');
    const cs = getComputedStyle(el);
    const o = { children: trimRuns(runs), ...extra };
    if (ALIGN[cs.textAlign]) o.alignment = ALIGN[cs.textAlign];
    if (HEAD[el.tagName]) o.heading = HEAD[el.tagName];
    if (el.tagName === 'BLOCKQUOTE') o.indent = { left: 720 };
    return new D.Paragraph(o);
  }
  const hasBlockKids = el => [...el.children].some(c => BLOCK.test(c.tagName));
  // walk a container; mixed inline content becomes paragraphs
  function walk(container, out, list) {
    let pending = [];
    const flush = () => {
      if (!pending.length) return;
      const runs = [];
      for (const n of pending) {
        if (n.nodeType === 3) { const t = n.nodeValue.replace(/\s+/g, ' '); if (t.trim()) runs.push(new D.TextRun(runOpts(n.parentElement, t))); }
        else { const holder = []; inline({ childNodes: [n] }, holder); runs.push(...holder); }
      }
      if (runs.length) out.push(new D.Paragraph({ children: runs, ...(list || {}) }));
      pending = [];
    };
    for (const n of container.childNodes) {
      if (n.nodeType === 1 && BLOCK.test(n.tagName)) {
        flush();
        const t = n.tagName;
        if (t === 'HR') { out.push(n.classList.contains('pb') ? new D.Paragraph({ children: [new D.PageBreak()] }) : new D.Paragraph({ border: { bottom: { style: D.BorderStyle.SINGLE, size: 6, color: '999999', space: 1 } }, children: [] })); }
        else if (t === 'UL' || t === 'OL') {
          const lvl = list ? list._lvl + 1 : 0;
          const inst = t === 'OL' ? ++listInst : 0;
          for (const li of n.children) {
            if (li.tagName !== 'LI') { walk(li, out, list); continue; }
            const num = { numbering: { reference: t === 'OL' ? 'nums' : 'bullets', level: Math.min(lvl, 4), ...(t === 'OL' ? { instance: inst } : {}) } };
            num._lvl = lvl;
            const nested = [...li.children].filter(c => c.tagName === 'UL' || c.tagName === 'OL');
            const runs = [];
            for (const c of li.childNodes) { if (c.nodeType === 1 && (c.tagName === 'UL' || c.tagName === 'OL')) continue; if (c.nodeType === 1 && BLOCK.test(c.tagName)) inline(c, runs); else inline({ childNodes: [c] }, runs); }
            const p = { children: runs, numbering: num.numbering };
            const al = ALIGN[getComputedStyle(li).textAlign]; if (al) p.alignment = al;
            out.push(new D.Paragraph(p));
            for (const nl of nested) walk({ childNodes: [nl] }, out, num);
          }
        }
        else if (t === 'TABLE' || t === 'THEAD' || t === 'TBODY') {
          if (t !== 'TABLE') { walk(n, out, list); continue; }
          const rows = [...n.rows].map(tr => new D.TableRow({
            children: [...tr.cells].map(td => {
              const cellOut = []; walk(td, cellOut);
              if (!cellOut.length) cellOut.push(new D.Paragraph({ children: [] }));
              const bg = cssColorHex(getComputedStyle(td).backgroundColor);
              return new D.TableCell({ children: cellOut, columnSpan: td.colSpan > 1 ? td.colSpan : undefined, ...(bg && bg !== 'ffffff' ? { shading: { type: D.ShadingType.CLEAR, color: 'auto', fill: bg } } : {}) });
            })
          }));
          if (rows.length) out.push(new D.Table({ rows, width: { size: 100, type: D.WidthType.PERCENTAGE } }));
        }
        else if (t === 'TR') walk(n, out, list);
        else if (hasBlockKids(n)) walk(n, out, list);
        else out.push(para(n, list || {}));
      } else if (n.nodeType === 3 && !n.nodeValue.trim() && !pending.length) {
        continue;
      } else pending.push(n);
    }
    flush();
  }
  const children = [];
  walk(root, children);
  if (!children.length) children.push(new D.Paragraph({ children: [] }));
  const L = [0, 1, 2, 3, 4];
  const doc = new D.Document({
    creator: 'Universal Doc',
    styles: {
      default: {
        document: { run: { font: 'Calibri', size: 24, color: '111111' }, paragraph: { spacing: { after: 120 } } },
        heading1: { run: { font: 'Calibri', size: 44, bold: true, color: '111111' }, paragraph: { spacing: { before: 120, after: 120 } } },
        heading2: { run: { font: 'Calibri', size: 34, bold: true, color: '111111' }, paragraph: { spacing: { before: 120, after: 100 } } },
        heading3: { run: { font: 'Calibri', size: 28, bold: true, color: '111111' }, paragraph: { spacing: { before: 100, after: 80 } } }
      }
    },
    numbering: {
      config: [
        { reference: 'bullets', levels: L.map(l => ({ level: l, format: D.LevelFormat.BULLET, text: ['•', '◦', '▪', '•', '◦'][l], alignment: D.AlignmentType.LEFT, style: { paragraph: { indent: { left: 720 * (l + 1), hanging: 360 } } } })) },
        { reference: 'nums', levels: L.map(l => ({ level: l, format: [D.LevelFormat.DECIMAL, D.LevelFormat.LOWER_LETTER, D.LevelFormat.LOWER_ROMAN, D.LevelFormat.DECIMAL, D.LevelFormat.LOWER_LETTER][l], text: `%${l + 1}.`, alignment: D.AlignmentType.LEFT, style: { paragraph: { indent: { left: 720 * (l + 1), hanging: 360 } } } })) }
      ]
    },
    sections: [{ properties: { page: { size: { width: 12240, height: 15840 }, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } }, children }]
  });
  return D.Packer.toBlob(doc);
}
async function saveDocx() {
  const b = busy('Making DOCX file…');
  let blob;
  try { blob = await buildDocx(ed); } finally { b.done(); }
  await saveFile(wordName.endsWith('.docx') ? wordName : baseName(wordName) + '.docx', blob);
}

// ---------- Word -> PDF ----------
async function htmlToPdfBlob(root, opts = {}) {
  await need('pdfmake');
  const imgs = await prepImages(root, 624);
  const clone = root.cloneNode(true);
  const srcImgs = [...root.querySelectorAll('img')], cImgs = [...clone.querySelectorAll('img')];
  cImgs.forEach((ci, i) => {
    const m = imgs.get(srcImgs[i]);
    if (!m) { ci.remove(); return; }
    ci.src = m.url; ci.removeAttribute('style');
    ci.setAttribute('width', Math.min(468, Math.round(m.w * 0.75)));
  });
  clone.querySelectorAll('hr.pb').forEach(hr => { const nx = hr.nextElementSibling; if (nx) nx.classList.add('page-break'); hr.remove(); });
  clone.querySelectorAll('font').forEach(f => { const s = document.createElement('span'); if (f.color) s.style.color = f.color; while (f.firstChild) s.appendChild(f.firstChild); f.replaceWith(s); });
  clone.querySelectorAll('table').forEach(t => { const r = t.rows[0]; if (!r) return; let n = 0; for (const c of r.cells) n += c.colSpan || 1; t.setAttribute('data-pdfmake', JSON.stringify({ widths: Array.from({ length: n }, (_, i) => i === 0 ? '*' : 'auto') })); });
  const content = window.htmlToPdfmake(clone.innerHTML, { window, defaultStyles: { h1: { fontSize: 22, bold: true, marginBottom: 6 }, h2: { fontSize: 17, bold: true, marginBottom: 5 }, h3: { fontSize: 14, bold: true, marginBottom: 4 }, p: { margin: [0, 0, 0, 6] } } });
  const dd = { pageSize: 'LETTER', pageOrientation: opts.landscape ? 'landscape' : 'portrait', pageMargins: [72, 72, 72, 72], content, defaultStyle: { fontSize: 12 }, pageBreakBefore: n => !!(n.style && n.style.includes && n.style.includes('page-break')) };
  return new Promise((res, rej) => { try { window.pdfMake.createPdf(dd).getBlob(res); } catch (e) { rej(e); } });
}
async function saveWordPdf() {
  const b = busy('Making PDF…');
  let blob;
  try { blob = await htmlToPdfBlob(ed); } finally { b.done(); }
  await saveFile(baseName(wordName) + '.pdf', blob);
}

// ---------- templates ----------
const TPL = {
  invoice: () => `<h1>INVOICE</h1>
<table><tr><td style="width:50%"><b>Your business name</b><br>Street address<br>City, State ZIP<br>Phone · Email</td><td style="text-align:right">Invoice #: 0001<br>Date: ${esc(todayStr())}<br>Due date: ___________</td></tr></table>
<h3>Bill to</h3><p>Customer name<br>Street address<br>City, State ZIP</p>
<table><tr><td style="background-color:#111214;color:#ffffff"><b>Item</b></td><td style="background-color:#111214;color:#ffffff"><b>Qty</b></td><td style="background-color:#111214;color:#ffffff"><b>Price</b></td><td style="background-color:#111214;color:#ffffff"><b>Amount</b></td></tr>
<tr><td>Item description</td><td>1</td><td>$0.00</td><td>$0.00</td></tr><tr><td><br></td><td><br></td><td><br></td><td><br></td></tr><tr><td><br></td><td><br></td><td><br></td><td><br></td></tr>
<tr><td colspan="3" style="text-align:right">Subtotal</td><td>$0.00</td></tr><tr><td colspan="3" style="text-align:right">Sales tax</td><td>$0.00</td></tr><tr><td colspan="3" style="text-align:right"><b>Total due</b></td><td><b>$0.00</b></td></tr></table>
<p><b>Payment:</b> How you’d like to be paid.</p><p>Thank you for your business!</p>`,
  packing: () => `<h1>Packing slip</h1>
<table><tr><td style="width:50%"><b>From</b><br>Your business name<br>Street address<br>City, State ZIP</td><td><b>Ship to</b><br>Customer name<br>Street address<br>City, State ZIP</td></tr></table>
<p>Order #: _________ &nbsp;&nbsp; Order date: ${esc(todayStr())} &nbsp;&nbsp; Ship date: _________</p>
<table><tr><td style="background-color:#111214;color:#ffffff"><b>Item</b></td><td style="background-color:#111214;color:#ffffff"><b>Options</b></td><td style="background-color:#111214;color:#ffffff"><b>Qty</b></td></tr>
<tr><td>Item name</td><td>Color / size</td><td>1</td></tr><tr><td><br></td><td><br></td><td><br></td></tr><tr><td><br></td><td><br></td><td><br></td></tr></table>
<p><b>Note to customer:</b> Thanks for your order! Questions? Reach us at your email.</p>`,
  care: () => `<h1 style="text-align:center">Care card</h1>
<p style="text-align:center"><b>Product name</b></p>
<h3>Light</h3><p>How much light it needs.</p>
<h3>Water</h3><p>How often and how much to water.</p>
<h3>Care tips</h3><ul><li>Tip one</li><li>Tip two</li><li>Tip three</li></ul>
<h3>Good to know</h3><p>Anything to watch out for.</p>
<p style="text-align:center"><i>Thank you for supporting a small business!</i></p>`,
  letter: () => `<p>Your name<br>Street address<br>City, State ZIP</p><p>${esc(todayStr())}</p><p>Recipient name<br>Street address<br>City, State ZIP</p><p>Dear Name,</p><p>Write your letter here.</p><p>Sincerely,</p><p><br></p><p>Your name</p>`
};
const TPL_NAMES = { invoice: 'Invoice', packing: 'Packing slip', care: 'Care card', letter: 'Letter' };
async function chooseTemplate() {
  const v = await dialog({ title: 'Start from a template', text: 'Each one opens as a document you can change, then save as DOCX or PDF.', acts: Object.entries(TPL_NAMES).map(([k, n]) => ({ label: n, value: k })).concat([{ label: 'Cancel', value: null }]) });
  if (v && TPL[v]) openWord(TPL[v](), TPL_NAMES[v] + '.docx', true);
}
// ---------- PDF viewer & editor ----------
const P = { bytes: null, name: 'Document.pdf', doc: null, pages: [], zoom: 1, scale: 1, tool: 'hand', anns: [], locked: false, color: '#111111', size: 14, io: null, sel: null };
const PSVG = {
  hand: '<svg viewBox="0 0 24 24"><path d="M8 13V5.5a1.5 1.5 0 013 0V12M11 11.5V4.5a1.5 1.5 0 013 0V12M14 11.5V6.5a1.5 1.5 0 013 0V14c0 4-2.5 7-6.5 7-3 0-4.5-1.5-6-4l-1.6-3a1.5 1.5 0 012.6-1.5L8 15"/></svg>',
  text: '<svg viewBox="0 0 24 24"><path d="M5 6V4h14v2M12 4v16M9 20h6"/></svg>',
  hl: '<svg viewBox="0 0 24 24"><path d="M4 20h8M14.5 4.5l5 5L11 18H6v-5z"/></svg>',
  ink: '<svg viewBox="0 0 24 24"><path d="M3 17c3-6 5-9 7-9s0 8 3 8 4-6 8-9"/></svg>',
  wo: '<svg viewBox="0 0 24 24"><rect x="4" y="7" width="16" height="10" rx="1"/><path d="M8 12h8"/></svg>'
};
$('#pdfBar').innerHTML = `
<button class="btn pri sm" data-p="save">Save PDF</button>
<button class="btn sm" data-p="print">${PRINT_ICO} Print</button>
<span class="sep"></span>
<button class="tool on" data-t="hand" title="Move and select">${PSVG.hand} Select</button>
<button class="tool" data-t="text" title="Add text">${PSVG.text} Text</button>
<button class="tool" data-t="hl" title="Highlight">${PSVG.hl} Highlight</button>
<button class="tool" data-t="ink" title="Draw">${PSVG.ink} Draw</button>
<button class="tool" data-t="wo" title="White-out">${PSVG.wo} White-out</button>
<select class="tool" id="pSize" aria-label="Text size">${[8, 10, 12, 14, 16, 18, 24, 32].map(n => `<option value="${n}" ${n === 14 ? 'selected' : ''}>${n} pt</option>`).join('')}</select>
<select class="tool" id="pColor" aria-label="Color"><option value="#111111">Black</option><option value="#1a4fd6">Blue</option><option value="#d11a1a">Red</option><option value="#0b8a3a">Green</option></select>
<button class="tool" data-p="undo" title="Undo last mark">${SVG.undo}</button>
<span class="sep"></span>
<button class="tool" data-p="zout" aria-label="Zoom out">−</button>
<button class="tool" data-p="zin" aria-label="Zoom in">+</button>
<span class="sep"></span>
<button class="tool" data-p="pages">Pages</button>
<button class="tool" data-p="word">Edit as document</button>
<button class="tool" data-p="combine">Combine</button>
<button class="tool" data-p="shrink">Shrink</button>
<button class="tool" data-p="ocr">Read text</button>`;
$('#pdfBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.t) return setTool(b.dataset.t);
  const a = b.dataset.p;
  const fn = { save: savePdf, print: () => printFlow(P.name, async () => new Blob([await bakedBytes()], { type: 'application/pdf' })), undo: async () => { P.anns.pop(); P.sel = null; drawAllAnns(); }, zout: () => rezoom(1 / 1.25), zin: () => rezoom(1.25), pages: openOrganize, word: pdfToWord, combine: () => openCombine(true), shrink: shrinkPdf, ocr: ocrPdf }[a];
  fn && Promise.resolve(fn()).catch(fail);
});
$('#pSize').onchange = e => { P.size = +e.target.value; if (P.sel && P.sel.type === 'tx') { P.sel.size = P.size; drawAllAnns(); } };
$('#pColor').onchange = e => { P.color = e.target.value; if (P.sel && (P.sel.type === 'tx' || P.sel.type === 'ink')) { P.sel.color = P.color; drawAllAnns(); } };

function setTool(t) {
  P.tool = t; P.sel = null;
  $$('#pdfBar [data-t]').forEach(b => b.classList.toggle('on', b.dataset.t === t));
  P.pages.forEach(p => { p.ov.className = 'ov mode-' + t; });
  drawAllAnns();
}
async function rezoom(k) { P.zoom = Math.max(0.4, Math.min(4, P.zoom * k)); await renderPages(); }

async function openPdf(bytes, name, keepAnns) {
  let b = busy('Opening PDF…');
  try {
    await need('pdfjs');
    const lib = window.pdfjsLib;
    let pw, doc;
    for (; ;) {
      try { doc = await lib.getDocument({ data: bytes.slice(0), password: pw, isEvalSupported: false }).promise; break; }
      catch (e) {
        if (e && e.name === 'PasswordException') {
          b.done();
          openPdf.pw = null;
          const ok = await dialog({ title: 'This PDF needs a password', html: '<input class="field" type="password" id="pw" autocomplete="off">', acts: [{ label: 'Cancel', value: false }, { label: 'Open', pri: 1, run: d => { openPdf.pw = d.querySelector('#pw').value; } }] });
          if (!ok || !openPdf.pw) return;
          pw = openPdf.pw; b = busy('Opening PDF…');
          continue;
        }
        throw e;
      }
    }
    P.doc = doc; P.bytes = bytes; P.name = name || 'Document.pdf'; P.locked = !!pw;
    if (!keepAnns) { P.anns = []; P.zoom = 1; }
    P.sel = null;
    if (!P.locked) { try { await need('pdflib'); await window.PDFLib.PDFDocument.load(bytes); } catch (e) { if (/encrypt/i.test(e.message || '')) P.locked = true; } }
    show('pdf', P.name);
    leaveGuard = async () => !P.anns.length || await dialog({ title: 'Leave without saving?', text: 'Your marks on this PDF haven’t been saved yet.', acts: [{ label: 'Stay', value: false }, { label: 'Leave', pri: 1, value: true }] });
    await renderPages();
    setTool(P.tool);
    const opened = P.bytes;
    buildPdfSide().catch(() => { }).then(() => pdfSmart(opened));
  } finally { b.done(); }
}

async function renderPages() {
  const box = $('#pages');
  box.innerHTML = '';
  P.io && P.io.disconnect();
  P.pages = [];
  const n = P.doc.numPages;
  const first = await P.doc.getPage(1);
  const w1 = first.getViewport({ scale: 1 }).width;
  const avail = Math.max(260, box.clientWidth - 24);
  P.scale = Math.min(1.6, avail / w1) * P.zoom;
  P.io = new IntersectionObserver(ents => ents.forEach(en => { if (en.isIntersecting) renderPage(+en.target.dataset.i); }), { root: null, rootMargin: '800px 0px' });
  for (let i = 0; i < n; i++) {
    const page = i === 0 ? first : await P.doc.getPage(i + 1);
    const vp = page.getViewport({ scale: P.scale });
    const el = document.createElement('div'); el.className = 'pg'; el.dataset.i = i;
    el.style.width = vp.width + 'px'; el.style.height = vp.height + 'px';
    const canvas = document.createElement('canvas'); canvas.style.width = vp.width + 'px'; canvas.style.height = vp.height + 'px';
    const ov = document.createElement('div'); ov.className = 'ov mode-' + P.tool;
    const num = document.createElement('span'); num.className = 'num'; num.textContent = (i + 1) + ' / ' + n;
    el.append(canvas, ov, num); box.appendChild(el);
    const rec = { page, vp, el, canvas, ov, rendered: false };
    P.pages.push(rec);
    wireOverlay(i);
    P.io.observe(el);
    drawAnns(i);
  }
}
async function renderPage(i) {
  const r = P.pages[i]; if (!r || r.rendered) return;
  r.rendered = true;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const vp = r.page.getViewport({ scale: P.scale * dpr });
  r.canvas.width = Math.floor(vp.width); r.canvas.height = Math.floor(vp.height);
  try { await r.page.render({ canvasContext: r.canvas.getContext('2d'), viewport: vp, annotationMode: window.pdfjsLib.AnnotationMode.ENABLE }).promise; }
  catch (e) { console.warn(e); r.rendered = false; }
}

// ----- marks -----
const hexRgb = h => { const n = parseInt(h.slice(1), 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };
function vpRect(vp, a) {
  const r = vp.convertToViewportRectangle([a.x1, a.y1, a.x2, a.y2]);
  return { l: Math.min(r[0], r[2]), t: Math.min(r[1], r[3]), w: Math.abs(r[2] - r[0]), h: Math.abs(r[3] - r[1]) };
}
function drawAllAnns() { P.pages.forEach((_, i) => drawAnns(i)); }
function drawAnns(i) {
  const pg = P.pages[i]; if (!pg) return;
  pg.ov.querySelectorAll('.an').forEach(e => e.remove());
  const vp = pg.vp;
  P.anns.forEach(a => {
    if (a.page !== i) return;
    const el = document.createElement('div');
    el.className = 'an ' + ({ hl: 'hl', wo: 'wo', tx: 'tx', ink: 'ink' }[a.type]) + (P.sel === a ? ' sel' : '');
    if (a.type === 'hl' || a.type === 'wo') {
      const r = vpRect(vp, a); Object.assign(el.style, { left: r.l + 'px', top: r.t + 'px', width: r.w + 'px', height: r.h + 'px' });
    } else if (a.type === 'tx') {
      const [x, y] = vp.convertToViewportPoint(a.x, a.y);
      Object.assign(el.style, { left: x + 'px', top: y + 'px', fontSize: a.size * P.scale + 'px', color: a.color });
      el.textContent = a.text;
    } else if (a.type === 'ink') {
      const pts = a.pts.map(p => vp.convertToViewportPoint(p[0], p[1]));
      const pad = a.w * P.scale + 4;
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      const l = Math.min(...xs) - pad, t = Math.min(...ys) - pad, w = Math.max(...xs) - l + pad, h = Math.max(...ys) - t + pad;
      Object.assign(el.style, { left: l + 'px', top: t + 'px', width: w + 'px', height: h + 'px' });
      el.innerHTML = `<svg viewBox="0 0 ${w} ${h}" style="position:absolute;inset:0;width:100%;height:100%"><polyline fill="none" stroke="${esc(a.color)}" stroke-width="${a.w * P.scale}" stroke-linecap="round" stroke-linejoin="round" points="${pts.map(p => (p[0] - l).toFixed(1) + ',' + (p[1] - t).toFixed(1)).join(' ')}"/></svg>`;
    }
    const x = document.createElement('button'); x.className = 'x'; x.type = 'button'; x.textContent = '×'; x.setAttribute('aria-label', 'Delete mark');
    x.addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); P.anns = P.anns.filter(z => z !== a); P.sel = null; drawAllAnns(); });
    el.appendChild(x);
    el.addEventListener('pointerdown', e => {
      if (P.tool !== 'hand' && !(P.tool === 'text' && a.type === 'tx')) return;
      e.stopPropagation();
      if (a.type === 'tx' && (P.sel === a || P.tool === 'text')) { editText(i, a); return; }
      P.sel = a; drawAllAnns();
    });
    pg.ov.appendChild(el);
  });
}
function localXY(e, el) { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; }
function wireOverlay(i) {
  const pg = P.pages[i], ov = pg.ov;
  ov.addEventListener('pointerdown', e => {
    if (e.target.tagName === 'TEXTAREA') return;
    if (P.tool === 'hand') { if (P.sel) { P.sel = null; drawAllAnns(); } return; }
    e.preventDefault();
    const [x0, y0] = localXY(e, ov);
    if (P.tool === 'text') { editText(i, null, x0, y0); return; }
    ov.setPointerCapture(e.pointerId);
    const vp = pg.vp;
    let tmp, pts = [[x0, y0]];
    if (P.tool === 'hl' || P.tool === 'wo') { tmp = document.createElement('div'); tmp.className = 'an ' + P.tool; ov.appendChild(tmp); }
    else { tmp = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); tmp.innerHTML = `<polyline fill="none" stroke="${esc(P.color)}" stroke-width="${2 * P.scale}" stroke-linecap="round" stroke-linejoin="round"/>`; ov.appendChild(tmp); }
    const move = ev => {
      const [x, y] = localXY(ev, ov);
      if (P.tool === 'ink') { pts.push([x, y]); tmp.firstChild.setAttribute('points', pts.map(p => p.join(',')).join(' ')); }
      else Object.assign(tmp.style, { left: Math.min(x, x0) + 'px', top: Math.min(y, y0) + 'px', width: Math.abs(x - x0) + 'px', height: Math.abs(y - y0) + 'px' });
      if (P.tool !== 'ink') pts[1] = [x, y];
    };
    const up = () => {
      ov.removeEventListener('pointermove', move); ov.removeEventListener('pointerup', up); ov.removeEventListener('pointercancel', up);
      tmp.remove();
      if (P.tool === 'ink') {
        if (pts.length < 2) pts.push([x0 + 0.5, y0 + 0.5]);
        P.anns.push({ type: 'ink', page: i, color: P.color, w: 2, pts: pts.map(p => vp.convertToPdfPoint(p[0], p[1])) });
      } else {
        const [x1, y1] = pts[1] || pts[0];
        if (Math.abs(x1 - x0) < 4 || Math.abs(y1 - y0) < 4) return;
        const a = vp.convertToPdfPoint(x0, y0), b = vp.convertToPdfPoint(x1, y1);
        P.anns.push({ type: P.tool, page: i, x1: Math.min(a[0], b[0]), y1: Math.min(a[1], b[1]), x2: Math.max(a[0], b[0]), y2: Math.max(a[1], b[1]) });
      }
      drawAnns(i);
    };
    ov.addEventListener('pointermove', move); ov.addEventListener('pointerup', up); ov.addEventListener('pointercancel', up);
  });
}
function editText(i, ann, x, y) {
  const pg = P.pages[i], vp = pg.vp;
  if (ann) { [x, y] = vp.convertToViewportPoint(ann.x, ann.y); }
  const ta = document.createElement('textarea');
  ta.wrap = 'off'; ta.rows = 1; ta.setAttribute('aria-label', 'Text to add');
  const size = ann ? ann.size : P.size, color = ann ? ann.color : P.color;
  Object.assign(ta.style, { left: x + 'px', top: y + 'px', fontSize: size * P.scale + 'px', color, width: Math.max(120, Math.min(420, vp.width - x - 6)) + 'px' });
  ta.value = ann ? ann.text : '';
  if (ann) { P.anns = P.anns.filter(z => z !== ann); drawAnns(i); }
  pg.ov.appendChild(ta);
  const fit = () => { ta.style.height = 'auto'; ta.style.height = ta.scrollHeight + 2 + 'px'; };
  ta.addEventListener('input', fit); fit();
  setTimeout(() => ta.focus(), 30);
  ta.addEventListener('keydown', e => { if (e.key === 'Escape') ta.blur(); });
  ta.addEventListener('blur', () => {
    const t = ta.value.replace(/\s+$/, '');
    ta.remove();
    if (t) {
      const p = vp.convertToPdfPoint(x, y), q = vp.convertToPdfPoint(x, y + 10), r = vp.convertToPdfPoint(x + 10, y);
      let dx = q[0] - p[0], dy = q[1] - p[1]; const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
      const ang = Math.atan2(r[1] - p[1], r[0] - p[0]) * 180 / Math.PI;
      const a = { type: 'tx', page: i, x: p[0], y: p[1], down: [dx, dy], ang, size, color, text: t };
      P.anns.push(a);
    }
    drawAnns(i);
  }, { once: true });
}

// ----- saving -----
function winAnsi(s) {
  return String(s).replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, '-').replace(/…/g, '...').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');
}
async function bakedBytes() {
  if (!P.anns.length) return P.bytes;
  if (P.locked) throw new Error('This PDF is locked by its maker, so marks can’t be saved into it. You can still use Shrink → “Pages as pictures” to save a copy.');
  await need('pdflib');
  const { PDFDocument, rgb, StandardFonts, BlendMode, degrees, LineCapStyle } = window.PDFLib;
  const doc = await PDFDocument.load(P.bytes);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const pages = doc.getPages();
  for (const a of P.anns) {
    const pg = pages[a.page]; if (!pg) continue;
    if (a.type === 'hl') pg.drawRectangle({ x: a.x1, y: a.y1, width: a.x2 - a.x1, height: a.y2 - a.y1, color: rgb(1, 0.9, 0), opacity: 0.38, blendMode: BlendMode.Multiply });
    else if (a.type === 'wo') pg.drawRectangle({ x: a.x1, y: a.y1, width: a.x2 - a.x1, height: a.y2 - a.y1, color: rgb(1, 1, 1) });
    else if (a.type === 'ink') {
      const c = rgb(...hexRgb(a.color));
      for (let k = 1; k < a.pts.length; k++) pg.drawLine({ start: { x: a.pts[k - 1][0], y: a.pts[k - 1][1] }, end: { x: a.pts[k][0], y: a.pts[k][1] }, thickness: a.w, color: c, lineCap: LineCapStyle.Round });
    } else if (a.type === 'tx') {
      const c = rgb(...hexRgb(a.color));
      a.text.split('\n').forEach((line, k) => {
        const d = a.size * (0.93 + 1.2 * k);
        pg.drawText(winAnsi(line), { x: a.x + a.down[0] * d, y: a.y + a.down[1] * d, size: a.size, font, color: c, rotate: degrees(a.ang) });
      });
    }
  }
  return doc.save();
}
async function savePdf() {
  const b = busy('Saving PDF…');
  let bytes;
  try { bytes = await bakedBytes(); } finally { b.done(); }
  const name = P.anns.length ? baseName(P.name) + ' (edited).pdf' : P.name;
  if (await saveFile(name, bytes)) leaveGuardOff();
}
function unsavedGuard(msg) { leaveGuard = () => dialog({ title: 'Leave without saving?', text: msg, acts: [{ label: 'Stay', value: false }, { label: 'Leave', pri: 1, value: true }] }); }
function leaveGuardOff() { P.savedAt = P.anns.length; leaveGuard = async () => P.anns.length === P.savedAt || await dialog({ title: 'Leave without saving?', text: 'You have marks that haven’t been saved yet.', acts: [{ label: 'Stay', value: false }, { label: 'Leave', pri: 1, value: true }] }); }

// ----- the obvious next step for this PDF -----
const FORM_ICO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h3M8 16h3"/><rect x="13" y="11" width="4" height="6" rx="1"/></svg>';
const SCAN_ICO = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M4 7V4h3M17 4h3v3M20 17v3h-3M7 20H4v-3M8 9h8M8 12h8M8 15h5"/></svg>';
async function pdfSmart(opened) {
  const still = () => curView === 'pdf' && P.bytes === opened;
  try {
    if (await looksLikeLabel(P.doc)) { if (still()) smart(LABEL_ICO, 'This looks like a shipping label', 'It can be cropped and sized for a label printer.', [['Print as a label', () => printFlow(P.name, async () => new Blob([await bakedBytes()], { type: 'application/pdf' }), { size: '4x6' })]]); return; }
    const h = $('#formBox h3'), n = h && (h.textContent.match(/\d+/) || [])[0];
    if (n) { if (still()) smart(FORM_ICO, `This PDF has ${n} boxes to fill in`, (window.innerWidth < 900 ? 'Fill them in below the pages' : 'Fill them in on the right') + ', then save.', [['Save PDF', savePdf]]); return; }
    let chars = 0;
    for (let i = 1; i <= Math.min(3, P.doc.numPages); i++) chars += (await (await P.doc.getPage(i)).getTextContent()).items.map(x => x.str).join('').trim().length;
    if (!chars && still()) smart(SCAN_ICO, 'This PDF is a picture of pages', 'Its words can’t be copied or searched yet.', [['Pull out the words', ocrPdf]]);
  } catch (e) { }
}

// ----- side panel: info + form fields -----
async function buildPdfSide() {
  const s = $('#pdfSide');
  s.innerHTML = `<h3>${esc(P.name)}</h3><p>${P.doc.numPages} page${P.doc.numPages > 1 ? 's' : ''} · ${fmtSize(P.bytes.length)}${P.locked ? ' · locked by its maker' : ''}</p>
  <p><b>Text</b>: tap the page, type, tap away. <b>Highlight</b> and <b>White-out</b>: drag a box. <b>Draw</b>: drag to write or sign. With <b>Select</b>, tap a mark to remove it or tap text twice to change it.</p>
  <div id="formBox"></div>`;
  if (P.locked) return;
  try {
    await need('pdflib');
    const L = window.PDFLib;
    const doc = await L.PDFDocument.load(P.bytes);
    const fields = doc.getForm().getFields();
    if (!fields.length) return;
    const box = $('#formBox');
    const h = document.createElement('h3'); h.textContent = 'Fill in the form (' + fields.length + ' fields)'; box.appendChild(h);
    const list = document.createElement('div'); list.style.cssText = 'display:flex;flex-direction:column;gap:10px;margin-top:8px';
    fields.forEach((f, k) => {
      const lab = document.createElement('label');
      const nm = document.createElement('span'); nm.textContent = f.getName().split('.').pop(); lab.appendChild(nm);
      let inp = null;
      if (f instanceof L.PDFTextField) { inp = document.createElement(f.isMultiline() ? 'textarea' : 'input'); if (inp.tagName === 'INPUT') inp.type = 'text'; inp.className = 'field'; inp.value = f.getText() || ''; }
      else if (f instanceof L.PDFCheckBox) { lab.classList.add('chk'); inp = document.createElement('input'); inp.type = 'checkbox'; inp.checked = f.isChecked(); lab.prepend(inp); }
      else if (f instanceof L.PDFDropdown || f instanceof L.PDFOptionList || f instanceof L.PDFRadioGroup) {
        inp = document.createElement('select'); inp.className = 'field';
        const cur = f instanceof L.PDFRadioGroup ? f.getSelected() : (f.getSelected() || [])[0];
        ['', ...f.getOptions()].forEach(o => { const op = document.createElement('option'); op.value = o; op.textContent = o || '—'; if (o === cur) op.selected = true; inp.appendChild(op); });
      }
      if (!inp) return;
      inp.dataset.k = k;
      if (inp.type !== 'checkbox') lab.appendChild(inp);
      list.appendChild(lab);
    });
    box.appendChild(list);
    const go = document.createElement('button'); go.className = 'btn pri'; go.textContent = 'Put answers in the PDF'; go.style.marginTop = '10px';
    go.onclick = () => fillForm().catch(fail);
    box.appendChild(go);
  } catch (e) { console.warn('form read', e); }
}
async function fillForm() {
  const b = busy('Filling in…');
  try {
    const L = window.PDFLib;
    const doc = await L.PDFDocument.load(P.bytes);
    const fields = doc.getForm().getFields();
    $$('#formBox [data-k]').forEach(inp => {
      const f = fields[+inp.dataset.k]; if (!f) return;
      try {
        if (f instanceof L.PDFTextField) f.setText(winAnsi(inp.value));
        else if (f instanceof L.PDFCheckBox) inp.checked ? f.check() : f.uncheck();
        else if (f instanceof L.PDFRadioGroup) { if (inp.value) f.select(inp.value); else f.clear(); }
        else if (f instanceof L.PDFDropdown || f instanceof L.PDFOptionList) { if (inp.value) f.select(inp.value); else f.clear(); }
      } catch (e) { console.warn('field', e); }
    });
    const bytes = await doc.save();
    b.done();
    await openPdf(bytes, P.name, true);
    toast('Answers added. Tap Save PDF to keep them.');
    unsavedGuard('Your form answers haven’t been saved yet.');
  } finally { b.done(); }
}

// ----- PDF -> Word (to change the existing text) -----
async function pdfToWord() {
  const b = busy('Pulling the text out…');
  try {
    let html = '', chars = 0;
    for (let i = 1; i <= P.doc.numPages; i++) {
      b.set(`Reading page ${i} of ${P.doc.numPages}…`);
      const page = await P.doc.getPage(i);
      const tc = await page.getTextContent();
      const items = tc.items.filter(t => t.str && t.str.trim() || t.hasEOL).map(t => ({ s: t.str, x: t.transform[4], y: t.transform[5], h: Math.abs(t.height || Math.hypot(t.transform[2], t.transform[3])) || 10, w: t.width || 0 }));
      const lines = [];
      for (const it of items.sort((a, b) => b.y - a.y || a.x - b.x)) {
        const ln = lines.find(l => Math.abs(l.y - it.y) < Math.max(2, it.h * 0.45));
        if (ln) { ln.items.push(it); ln.h = Math.max(ln.h, it.h); } else lines.push({ y: it.y, h: it.h, items: [it] });
      }
      lines.sort((a, b) => b.y - a.y);
      const hs = lines.map(l => l.h).sort((a, b) => a - b); const med = hs[Math.floor(hs.length / 2)] || 10;
      const paras = []; let cur = null, prev = null;
      for (const l of lines) {
        l.items.sort((a, b) => a.x - b.x);
        let txt = '';
        l.items.forEach((it, k) => { if (k) { const p = l.items[k - 1]; if (it.x - (p.x + p.w) > it.h * 0.18 && !/\s$/.test(txt) && !/^\s/.test(it.s)) txt += ' '; } txt += it.s; });
        txt = txt.replace(/\s+/g, ' ').trim(); if (!txt) continue;
        chars += txt.length;
        const kind = l.h >= med * 1.8 ? 'h1' : l.h >= med * 1.3 ? 'h2' : 'p';
        const gap = prev ? prev.y - l.y : 0;
        if (!cur || kind !== cur.kind || kind !== 'p' || gap > Math.max(l.h, prev.h) * 1.6) { cur = { kind, text: txt }; paras.push(cur); }
        else cur.text = cur.text.endsWith('-') ? cur.text.slice(0, -1) + txt : cur.text + ' ' + txt;
        prev = l;
      }
      if (i > 1) html += '<hr class="pb">';
      html += paras.map(p => `<${p.kind}>${esc(p.text)}</${p.kind}>`).join('');
    }
    b.done();
    if (chars < 5) {
      const v = await dialog({ title: 'No typed text in this PDF', text: 'It looks like pictures of pages (a scan), so there are no words to change. “Read text” can pull the words out for you.', acts: [{ label: 'Cancel', value: null }, { label: 'Read text', pri: 1, value: 'ocr' }] });
      if (v === 'ocr') await ocrPdf();
      return;
    }
    await openWord(html, baseName(P.name) + '.docx', true);
    toast('Your PDF’s text is ready to edit. The layout is simpler than the original.', 5000);
  } finally { b.done(); }
}

async function renderPageCanvas(doc, i, targetW = 1600) {
  const page = await doc.getPage(i);
  const v1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: targetW / v1.width });
  const c = document.createElement('canvas'); c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: x, viewport: vp, annotationMode: window.pdfjsLib.AnnotationMode.ENABLE }).promise;
  return { c, w: v1.width, h: v1.height };
}
async function ocrPdf() {
  // typed PDFs already hold their words: no picture reading needed
  try {
    const typed = [];
    for (let i = 1; i <= P.doc.numPages; i++) { const tc = await (await P.doc.getPage(i)).getTextContent(); typed.push(tc.items.map(it => it.str + (it.hasEOL ? '\n' : ' ')).join('').replace(/[ \t]+\n/g, '\n').trim()); }
    if (typed.join('').replace(/\s/g, '').length > 20) { typed.by = 'device'; return showTextResult(typed, 'Text in this PDF'); }
  } catch (e) { }
  const n = Math.min(P.doc.numPages, 10);
  const b = busy('Getting pages ready…');
  const blobs = [];
  try { for (let i = 1; i <= n; i++) blobs.push(await canvasBlob((await renderPageCanvas(P.doc, i, 1600)).c, 'image/jpeg', 0.85)); } finally { b.done(); }
  const t = await readTextFromImages(blobs);
  if (t) showTextResult(t, P.doc.numPages > 10 ? 'Text from the first 10 pages' : 'Text found');
}

// ----- shrink -----
async function shrinkPdf() {
  const v = await dialog({
    title: 'Make this PDF smaller', html: `<p>Now: <b>${fmtSize(P.bytes.length)}</b></p>
    <div class="list" style="margin-top:10px">
    <label class="li chk"><input type="radio" name="sh" value="tidy" checked> <span><b>Tidy up</b><br><small>Keeps text you can select. Small savings.</small></span></label>
    <label class="li chk"><input type="radio" name="sh" value="good"> <span><b>Pages as pictures, good quality</b><br><small>Much smaller for scans and photos. Text can’t be selected after.</small></span></label>
    <label class="li chk"><input type="radio" name="sh" value="small"> <span><b>Pages as pictures, smallest</b><br><small>For emailing. Still readable on screen.</small></span></label></div>`,
    acts: [{ label: 'Cancel', value: null }, { label: 'Make smaller', pri: 1, run: d => { shrinkPdf.v = d.querySelector('input[name=sh]:checked').value; } }]
  });
  if (!v) return;
  const mode = shrinkPdf.v;
  const b = busy('Shrinking…');
  let out;
  try {
    await need('pdflib');
    const L = window.PDFLib;
    if (mode === 'tidy') {
      const doc = await L.PDFDocument.load(await bakedBytes());
      out = await doc.save({ useObjectStreams: true });
    } else {
      let src = P.doc;
      if (P.anns.length && !P.locked) src = await window.pdfjsLib.getDocument({ data: (await bakedBytes()).slice(0), isEvalSupported: false }).promise;
      const doc = await L.PDFDocument.create();
      const dpi = mode === 'good' ? 150 : 100, q = mode === 'good' ? 0.72 : 0.55;
      for (let i = 1; i <= src.numPages; i++) {
        b.set(`Shrinking page ${i} of ${src.numPages}…`);
        const pg = await src.getPage(i); const v1 = pg.getViewport({ scale: 1 });
        const r = await renderPageCanvas(src, i, v1.width * dpi / 72);
        const jpg = await doc.embedJpg(new Uint8Array(await (await canvasBlob(r.c, 'image/jpeg', q)).arrayBuffer()));
        const page = doc.addPage([r.w, r.h]); page.drawImage(jpg, { x: 0, y: 0, width: r.w, height: r.h });
      }
      out = await doc.save({ useObjectStreams: true });
    }
  } finally { b.done(); }
  const pct = Math.round((1 - out.length / P.bytes.length) * 100);
  const go = await dialog({ title: pct > 0 ? `Now ${fmtSize(out.length)}, ${pct}% smaller` : `This one didn’t get smaller (${fmtSize(out.length)})`, text: pct > 0 ? 'Save the smaller copy?' : 'Try “Pages as pictures” for a bigger drop.', acts: [{ label: 'Cancel', value: false }, { label: 'Save smaller copy', pri: 1, value: true }] });
  if (go) await saveFile(baseName(P.name) + ' (smaller).pdf', out);
}

// ---------- organize pages ----------
const O = { items: [] };
$('#orgBar').innerHTML = `<button class="btn sm" data-o="back">Back to PDF</button>
<button class="btn pri sm" data-o="apply">Apply changes</button>
<span class="sep"></span>
<button class="tool" data-o="all">Pick all</button><button class="tool" data-o="none">Pick none</button>
<span class="sep"></span>
<button class="tool" data-o="savepick">Save picked as PDF</button>
<button class="tool" data-o="split">Split into single pages</button>
<button class="tool" data-o="jpg">Save pages as JPG</button>`;
$('#orgBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const fn = { back: () => show('pdf', P.name), apply: orgApply, all: () => { O.items.forEach(x => x.picked = true); orgRender(); }, none: () => { O.items.forEach(x => x.picked = false); orgRender(); }, savepick: orgSavePicked, split: orgSplit, jpg: orgJpg }[b.dataset.o];
  fn && Promise.resolve(fn()).catch(fail);
});
async function openOrganize() {
  O.items = Array.from({ length: P.doc.numPages }, (_, i) => ({ src: i, rot: 0, picked: false, thumb: null }));
  show('org', P.name);
  orgRender();
  for (const it of O.items) {
    if (curView !== 'org') break;
    const r = await renderPageCanvas(P.doc, it.src + 1, 280);
    it.thumb = r.c.toDataURL('image/jpeg', 0.7);
    const img = $(`#orgGrid [data-src="${it.src}"] img`); if (img) img.src = it.thumb;
  }
}
function orgRender() {
  const g = $('#orgGrid');
  g.innerHTML = O.items.map((it, k) => `<div class="th${it.picked ? ' picked' : ''}" data-k="${k}" data-src="${it.src}">
    <img alt="Page ${it.src + 1}" ${it.thumb ? `src="${it.thumb}"` : ''} style="transform:rotate(${it.rot}deg);min-height:80px">
    <span class="lbl"><input type="checkbox" ${it.picked ? 'checked' : ''} aria-label="Pick page"> Page ${it.src + 1}</span>
    <div class="row"><button class="tool" data-a="l" aria-label="Rotate left">⟲</button><button class="tool" data-a="r" aria-label="Rotate right">⟳</button><button class="tool" data-a="up" aria-label="Move earlier">◀</button><button class="tool" data-a="dn" aria-label="Move later">▶</button><button class="tool" data-a="del" aria-label="Delete page">✕</button></div></div>`).join('');
  $('#orgHint').textContent = `${O.items.length} pages. Tap pages to pick them. Rotate, move or delete, then tap Apply changes. Or save just the picked pages as a new PDF.`;
}
$('#orgGrid').addEventListener('click', e => {
  const th = e.target.closest('.th'); if (!th) return;
  const k = +th.dataset.k, it = O.items[k];
  const a = e.target.closest('button')?.dataset.a;
  if (a === 'l') it.rot = (it.rot + 270) % 360;
  else if (a === 'r') it.rot = (it.rot + 90) % 360;
  else if (a === 'up' && k > 0) [O.items[k - 1], O.items[k]] = [O.items[k], O.items[k - 1]];
  else if (a === 'dn' && k < O.items.length - 1) [O.items[k + 1], O.items[k]] = [O.items[k], O.items[k + 1]];
  else if (a === 'del') { if (O.items.length > 1) O.items.splice(k, 1); else toast('A PDF needs at least one page.'); }
  else if (!a) it.picked = !it.picked;
  orgRender();
});
async function buildFrom(items) {
  if (P.locked) throw new Error('This PDF is locked by its maker, so its pages can’t be rearranged.');
  await need('pdflib');
  const L = window.PDFLib;
  const src = await L.PDFDocument.load(await bakedBytes());
  const doc = await L.PDFDocument.create();
  const pages = await doc.copyPages(src, items.map(i => i.src));
  pages.forEach((p, k) => { p.setRotation(L.degrees((p.getRotation().angle + items[k].rot) % 360)); doc.addPage(p); });
  return doc;
}
async function orgApply() {
  const b = busy('Applying…');
  let bytes;
  try { bytes = await (await buildFrom(O.items)).save(); } finally { b.done(); }
  P.anns = [];
  await openPdf(bytes, P.name);
  unsavedGuard('Your page changes haven’t been saved yet.');
  toast('Pages updated. Tap Save PDF to keep them.');
}
async function orgSavePicked() {
  const picked = O.items.filter(i => i.picked);
  if (!picked.length) return toast('Pick some pages first.');
  const b = busy('Making PDF…'); let bytes;
  try { bytes = await (await buildFrom(picked)).save(); } finally { b.done(); }
  await saveFile(`${baseName(P.name)} (pages ${picked.map(p => p.src + 1).join(',').slice(0, 40)}).pdf`, bytes);
}
async function orgSplit() {
  const b = busy('Splitting…'); let blob;
  try {
    await need('zip');
    const zip = new window.JSZip();
    for (let k = 0; k < O.items.length; k++) {
      b.set(`Page ${k + 1} of ${O.items.length}…`);
      zip.file(`${baseName(P.name)} - page ${k + 1}.pdf`, await (await buildFrom([O.items[k]])).save());
    }
    blob = await zip.generateAsync({ type: 'blob' });
  } finally { b.done(); }
  await saveFile(baseName(P.name) + ' (pages).zip', blob);
}
async function orgJpg() {
  const list = O.items.some(i => i.picked) ? O.items.filter(i => i.picked) : O.items;
  const b = busy('Making pictures…'); let blob, name;
  try {
    const one = list.length === 1;
    if (!one) await need('zip');
    const zip = one ? null : new window.JSZip();
    for (let k = 0; k < list.length; k++) {
      b.set(`Page ${k + 1} of ${list.length}…`);
      let c = (await renderPageCanvas(P.doc, list[k].src + 1, 2000)).c;
      if (list[k].rot) c = rotateCanvas(c, list[k].rot);
      const jb = await canvasBlob(c, 'image/jpeg', 0.9);
      if (one) { blob = jb; name = `${baseName(P.name)} - page ${list[k].src + 1}.jpg`; }
      else zip.file(`${baseName(P.name)} - page ${list[k].src + 1}.jpg`, jb);
    }
    if (!one) { blob = await zip.generateAsync({ type: 'blob' }); name = baseName(P.name) + ' (pictures).zip'; }
  } finally { b.done(); }
  await saveFile(name, blob);
}
function rotateCanvas(src, deg) {
  const c = document.createElement('canvas');
  const s = deg % 180 !== 0;
  c.width = s ? src.height : src.width; c.height = s ? src.width : src.height;
  const x = c.getContext('2d');
  x.translate(c.width / 2, c.height / 2); x.rotate(deg * Math.PI / 180); x.drawImage(src, -src.width / 2, -src.height / 2);
  return c;
}
// ---------- photo editor ----------
const pcv = $('#pcv');
const PH = { name: 'Photo.jpg', hist: [], cropping: false, crop: null, origSize: 0, origType: '' };
$('#photoBar').innerHTML = `
<button class="tool" data-ph="undo" title="Undo" aria-label="Undo">${SVG.undo}</button>
<span class="sep"></span>
<button class="tool" data-ph="rl">⟲ Rotate</button>
<button class="tool" data-ph="rr">⟳ Rotate</button>
<button class="tool" data-ph="flip">⇋ Flip</button>
<button class="tool" data-ph="crop" id="cropBtn">Crop</button>
<button class="tool" data-ph="cropx" id="cropX" hidden>Cancel crop</button>
<button class="tool" data-ph="resize">Resize</button>
<button class="tool" data-ph="docfx">Document look</button>
<span class="sep"></span>
<button class="tool" data-ph="print">${PRINT_ICO} Print</button>
<button class="tool" data-ph="pdf">Save as PDF</button>
<button class="tool" data-ph="word">Put in a document</button>
<button class="tool" data-ph="ocr">Read text</button>`;
$('#photoBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const fn = { undo: phUndo, rl: () => phApply(c => rotateCanvas(c, 270)), rr: () => phApply(c => rotateCanvas(c, 90)), flip: () => phApply(flipCanvas), crop: phCrop, cropx: () => phCropMode(false), resize: phResize, docfx: () => phApply(c => docLook(c)), pdf: phPdf, print: () => printFlow(PH.name, async () => new Blob([await imagesToPdf([drawToCanvas(pcv, 3000, '#fff')])], { type: 'application/pdf' })), word: phWord, ocr: phOcr }[b.dataset.ph];
  fn && Promise.resolve(fn()).catch(fail);
});
function setCanvas(src) { pcv.width = src.width; pcv.height = src.height; pcv.getContext('2d').drawImage(src, 0, 0); phInfo(); estimateSoon(); }
function phApply(f) { PH.hist.push(copyCanvas(pcv)); if (PH.hist.length > 6) PH.hist.shift(); setCanvas(f(copyCanvas(pcv))); }
function phUndo() { const c = PH.hist.pop(); if (c) setCanvas(c); else toast('Nothing to undo'); }
function flipCanvas(src) { const c = document.createElement('canvas'); c.width = src.width; c.height = src.height; const x = c.getContext('2d'); x.translate(c.width, 0); x.scale(-1, 1); x.drawImage(src, 0, 0); return c; }
function docLook(src) {
  const c = copyCanvas(src), x = c.getContext('2d');
  const d = x.getImageData(0, 0, c.width, c.height), p = d.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < p.length; i += 4) { const l = (p[i] * 0.299 + p[i + 1] * 0.587 + p[i + 2] * 0.114) | 0; p[i] = l; hist[l]++; }
  const total = p.length / 4; let lo = 0, hi = 255, acc = 0;
  for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc > total * 0.02) { lo = i; break; } }
  acc = 0; for (let i = 255; i >= 0; i--) { acc += hist[i]; if (acc > total * 0.25) { hi = i; break; } }
  if (hi - lo < 30) { lo = Math.max(0, lo - 20); hi = Math.min(255, hi + 20); }
  for (let i = 0; i < p.length; i += 4) { let v = (p[i] - lo) * 255 / (hi - lo); v = v < 0 ? 0 : v > 255 ? 255 : v; v = 255 * Math.pow(v / 255, 1.25); p[i] = p[i + 1] = p[i + 2] = v; }
  x.putImageData(d, 0, 0);
  return c;
}
async function openPhoto(file) {
  const b = busy(isHeic(file) ? 'Opening HEIC photo…' : 'Opening picture…');
  try {
    const img = await toDrawable(file);
    let c;
    if (extOf(file.name) === 'svg' || file.type === 'image/svg+xml') {
      const w = natW(img), h = natH(img), k = 2048 / Math.max(w, h);
      c = document.createElement('canvas'); c.width = Math.round(w * k); c.height = Math.round(h * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
    } else c = drawToCanvas(img, 8000);
    PH.hist = []; PH.name = file.name; PH.origSize = file.size; PH.origType = isHeic(file) ? 'HEIC' : (extOf(file.name) || 'image').toUpperCase();
    phCropMode(false);
    show('photo', file.name);
    leaveGuard = null;
    buildPhotoSide();
    setCanvas(c);
    if (PH.origType === 'HEIC' || PH.origType === 'HEIF') smart('<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 16l5-5 4 4 3-3 6 6"/></svg>', 'HEIC photo', 'Most sites and apps want JPG. It’s set up to save as one.', [['Save as JPG', () => $('#phSave').click()]]);
  } finally { b.done(); }
}
function buildPhotoSide() {
  const heic = PH.origType === 'HEIC' || PH.origType === 'HEIF';
  $('#photoSide').innerHTML = `<h3>${esc(PH.name)}</h3><p id="phInfo"></p>
  <label>Save as <select id="phFmt"><option value="jpg" ${heic || PH.origType !== 'PNG' ? 'selected' : ''}>JPG (photos, small)</option><option value="png" ${PH.origType === 'PNG' ? 'selected' : ''}>PNG (sharp, keeps see-through)</option><option value="webp">WEBP (web, smallest)</option></select></label>
  <label id="phQL">Quality <input type="range" id="phQ" min="40" max="100" value="88"></label>
  <label>Size <select id="phMax"><option value="0">Keep current size</option><option value="3000">Longest side 3000 px</option><option value="2048">Longest side 2048 px</option><option value="1600">Longest side 1600 px</option><option value="1200">Longest side 1200 px</option><option value="800">Longest side 800 px</option></select></label>
  <p id="phEst">Working out file size…</p>
  <button class="btn pri" id="phSave">Save picture</button>
  <p class="hint">Original: ${esc(PH.origType)}, ${fmtSize(PH.origSize)}. Lower the quality or size to shrink the file.</p>`;
  ['#phFmt', '#phQ', '#phMax'].forEach(s => $(s).addEventListener('input', () => { $('#phQL').hidden = $('#phFmt').value === 'png'; estimateSoon(); }));
  $('#phQL').hidden = $('#phFmt').value === 'png';
  $('#phSave').onclick = () => phSave().catch(fail);
}
function phInfo() { const el = $('#phInfo'); if (el) el.textContent = `${pcv.width} × ${pcv.height} px`; }
async function phExport() {
  const fmt = $('#phFmt').value, q = +$('#phQ').value / 100, max = +$('#phMax').value;
  let c = pcv;
  if (max && Math.max(c.width, c.height) > max) c = drawToCanvas(c, max);
  if (fmt === 'jpg') { const w = document.createElement('canvas'); w.width = c.width; w.height = c.height; const x = w.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, w.width, w.height); x.drawImage(c, 0, 0); c = w; }
  const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[fmt];
  const blob = await canvasBlob(c, type, q);
  const realFmt = blob.type === 'image/png' && fmt !== 'png' ? 'png' : fmt;
  return { blob, name: baseName(PH.name) + '.' + realFmt };
}
let estT;
function estimateSoon() { clearTimeout(estT); estT = setTimeout(async () => { const el = $('#phEst'); if (!el || curView !== 'photo') return; try { const r = await phExport(); el.textContent = 'File will be about ' + fmtSize(r.blob.size); } catch (e) { el.textContent = ''; } }, 400); }
async function phSave() { const b = busy('Making picture…'); let r; try { r = await phExport(); } finally { b.done(); } await saveFile(r.name, r.blob); }
async function phResize() {
  phResize.v = null;
  const ok = await dialog({ title: 'Resize', html: `<p>Now ${pcv.width} × ${pcv.height} px. Shape stays the same.</p><label style="display:flex;flex-direction:column;gap:4px;margin-top:8px">New width (px) <input class="field" type="number" id="rw" min="16" max="12000" value="${pcv.width}"></label>`, acts: [{ label: 'Cancel', value: null }, { label: 'Resize', pri: 1, run: d => { phResize.v = +d.querySelector('#rw').value; } }] });
  const w = phResize.v; if (!ok || !w || w < 16) return;
  phApply(c => { const n = document.createElement('canvas'); n.width = Math.round(w); n.height = Math.round(c.height * w / c.width); const x = n.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(c, 0, 0, n.width, n.height); return n; });
}
function phCropMode(on) {
  PH.cropping = on; PH.crop = null;
  $('#cropbox').hidden = true;
  $('#cropBtn').textContent = on ? 'Apply crop' : 'Crop';
  $('#cropBtn').classList.toggle('on', on);
  $('#cropX').hidden = !on;
  if (on) toast('Drag across the picture to pick the part to keep.');
}
function phCrop() {
  if (!PH.cropping) return phCropMode(true);
  const r = PH.crop;
  if (!r || r.w < 4 || r.h < 4) return toast('Drag across the picture first.');
  phApply(c => { const n = document.createElement('canvas'); n.width = r.w; n.height = r.h; n.getContext('2d').drawImage(c, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h); return n; });
  phCropMode(false);
}
pcv.addEventListener('pointerdown', e => {
  if (!PH.cropping) return;
  e.preventDefault(); pcv.setPointerCapture(e.pointerId);
  const cr = pcv.getBoundingClientRect(), sr = $('#stage').getBoundingClientRect();
  const kx = pcv.width / cr.width, ky = pcv.height / cr.height;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const x0 = clamp(e.clientX, cr.left, cr.right), y0 = clamp(e.clientY, cr.top, cr.bottom);
  const box = $('#cropbox');
  const move = ev => {
    const x1 = clamp(ev.clientX, cr.left, cr.right), y1 = clamp(ev.clientY, cr.top, cr.bottom);
    const l = Math.min(x0, x1), t = Math.min(y0, y1), w = Math.abs(x1 - x0), h = Math.abs(y1 - y0);
    Object.assign(box.style, { left: l - sr.left + 'px', top: t - sr.top + 'px', width: w + 'px', height: h + 'px' }); box.hidden = false;
    PH.crop = { x: Math.round((l - cr.left) * kx), y: Math.round((t - cr.top) * ky), w: Math.round(w * kx), h: Math.round(h * ky) };
  };
  const up = () => { pcv.removeEventListener('pointermove', move); pcv.removeEventListener('pointerup', up); };
  pcv.addEventListener('pointermove', move); pcv.addEventListener('pointerup', up);
});
async function imagesToPdf(canvases, fitLetter = true) {
  await need('pdflib');
  const L = window.PDFLib;
  const doc = await L.PDFDocument.create();
  for (const c of canvases) {
    const jpg = await doc.embedJpg(new Uint8Array(await (await canvasBlob(c, 'image/jpeg', 0.85)).arrayBuffer()));
    let pw, ph;
    if (fitLetter) { [pw, ph] = c.width > c.height ? [792, 612] : [612, 792]; }
    else { pw = c.width * 0.75; ph = c.height * 0.75; }
    const k = Math.min(pw / c.width, ph / c.height);
    const w = c.width * k, h = c.height * k;
    doc.addPage([pw, ph]).drawImage(jpg, { x: (pw - w) / 2, y: (ph - h) / 2, width: w, height: h });
  }
  return doc.save();
}
async function phPdf() { const b = busy('Making PDF…'); let bytes; try { bytes = await imagesToPdf([drawToCanvas(pcv, 3000, '#fff')]); } finally { b.done(); } await saveFile(baseName(PH.name) + '.pdf', bytes); }
async function phWord() { const c = drawToCanvas(pcv, 1600, '#fff'); await openWord(`<p><img src="${c.toDataURL('image/jpeg', 0.88)}" style="width:${Math.min(624, c.width)}px"></p><p><br></p>`, baseName(PH.name) + '.docx', true); }
async function phOcr() { const bl = await canvasBlob(drawToCanvas(pcv, 2000, '#fff'), 'image/jpeg', 0.9); const t = await readTextFromImages([bl]); if (t) showTextResult(t, null, [bl]); }

// ---------- list tools: combine, batch photos, scan ----------
const LT = { mode: '', items: [] };
const PRESETS = {
  etsy: { label: 'Shop photo 4:3: 3000 × 2250', w: 3000, h: 2250, tag: 'shop-4x3' },
  shopify: { label: 'Shop photo square: 2048 × 2048', w: 2048, h: 2048, tag: 'shop-square' },
  long2000: { label: 'Keep shape, longest side 2000 px', long: 2000, tag: '2000' },
  original: { label: 'Keep original size (just convert)', tag: '' },
  custom: { label: 'Custom size', tag: 'custom' }
};
function openList(mode) {
  LT.mode = mode; LT.items = [];
  const titles = { combine: 'Combine into one PDF', batch: 'Photos for your shop', scan: 'Scan pages' };
  show('list', titles[mode]);
  leaveGuard = () => !LT.items.length || dialog({ title: 'Leave this?', text: 'The files you added here will be cleared.', acts: [{ label: 'Stay', value: false }, { label: 'Leave', pri: 1, value: true }] });
  const bars = {
    combine: `<button class="btn sm" data-l="add">Add PDFs or pictures</button><button class="btn pri sm" data-l="combine">Combine into one PDF</button>`,
    batch: `<button class="btn sm" data-l="add">Add photos</button><button class="btn pri sm" data-l="batch">Convert and save</button><button class="tool" data-l="clear">Clear list</button>`,
    scan: `<button class="btn pri sm" data-l="cam">Take a photo</button><button class="btn sm" data-l="addimg">Add from files</button><span class="sep"></span><button class="tool" data-l="scanpdf">Save as PDF</button><button class="tool" data-l="scanword">Make a document</button><button class="tool" data-l="scanocr">Read text</button>`
  };
  $('#listBar').innerHTML = bars[mode];
  const hints = {
    combine: 'Add PDFs and pictures, put them in order, then combine. Pictures become full pages.',
    batch: 'Add photos (HEIC, JPG, PNG or WEBP). Each one is sized and saved as a JPG. Several photos come as one ZIP file.',
    scan: 'Take a photo of each page. “Document look” makes it black and white and easy to read. On a computer, this picks photos from your files.'
  };
  $('#listHint').textContent = hints[mode];
  buildListSide();
  renderList();
}
function buildListSide() {
  const s = $('#listSide');
  if (LT.mode === 'batch') {
    s.innerHTML = `<h3>Settings</h3>
    <label>Size <select id="bPreset">${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${esc(p.label)}</option>`).join('')}</select></label>
    <div class="row" id="bCustom" hidden><label>Width <input class="field" type="number" id="bW" value="2000" min="100" max="8000"></label><label>Height <input class="field" type="number" id="bH" value="2000" min="100" max="8000"></label></div>
    <label id="bFitL">Fit <select id="bFit"><option value="pad">Show whole photo, fill edges white</option><option value="fill">Fill the frame, trim the edges</option></select></label>
    <label>Save as <select id="bFmt"><option value="jpg">JPG</option><option value="png">PNG</option></select></label>
    <label>Quality <input type="range" id="bQ" min="50" max="100" value="88"></label>
    <div class="prog" id="bProg" hidden><i></i></div>
    <p class="hint">Most online shops suggest at least 2000 px on the short side. Pick 4:3 or square to match your shop.</p>`;
    const sync = () => { const p = $('#bPreset').value; $('#bCustom').hidden = p !== 'custom'; $('#bFitL').hidden = !(p === 'etsy' || p === 'shopify' || p === 'custom'); };
    $('#bPreset').onchange = sync; sync();
  } else if (LT.mode === 'combine') {
    s.innerHTML = `<h3>How it works</h3><p>Pages come out in the order shown. Use the arrows to move files. Then tap Combine. The new PDF opens so you can check it and save.</p>`;
  } else {
    s.innerHTML = `<h3>Tips</h3><p>Lay the page flat in good light and fill the frame. Use Rotate if a page comes out sideways.</p><p>“Make a document” and “Read text” read the words on this device. Nothing is uploaded.</p>`;
  }
}
$('#listBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const fn = { add: ltAdd, combine: ltCombine, batch: ltBatch, clear: () => { LT.items = []; renderList(); }, cam: () => scanAdd('#camIn'), addimg: () => scanAdd('#multiIn'), scanpdf: scanPdf, scanword: scanWord, scanocr: scanOcr }[b.dataset.l];
  fn && Promise.resolve(fn()).catch(fail);
});
async function ltAdd() {
  const acc = LT.mode === 'combine' ? '.pdf,application/pdf,image/*,.heic,.heif' : 'image/*,.heic,.heif';
  const files = await pickFiles('#multiIn', { multiple: true, accept: acc });
  addListFiles(files);
}
function addListFiles(files) {
  for (const f of files) {
    const kind = extOf(f.name) === 'pdf' || f.type === 'application/pdf' ? 'pdf' : isImg(f) ? 'img' : null;
    if (!kind || (LT.mode === 'batch' && kind !== 'img')) { toast(f.name + ' isn’t a ' + (LT.mode === 'batch' ? 'photo' : 'PDF or picture')); continue; }
    const it = { file: f, name: f.name, kind, thumb: '' };
    LT.items.push(it);
    if (kind === 'img' && !isHeic(f)) decodeBlob(f).then(img => { it.thumb = drawToCanvas(img, 120, '#fff').toDataURL('image/jpeg', 0.7); renderList(); }).catch(() => { });
  }
  renderList();
}
function renderList() {
  const rows = $('#listRows');
  if (!LT.items.length) { rows.innerHTML = `<div class="li"><span class="nm">${LT.mode === 'scan' ? 'No pages yet. Tap “Take a photo” to scan the first page.' : 'Nothing added yet.'}</span></div>`; return; }
  rows.innerHTML = LT.items.map((it, k) => {
    const pic = it.thumb ? `<img src="${it.thumb}" alt="">` : `<span style="width:48px;height:48px;border-radius:6px;background:var(--bg);display:flex;align-items:center;justify-content:center;font-size:12px;color:var(--mute)">${esc(it.kind === 'pdf' ? 'PDF' : extOf(it.name).toUpperCase().slice(0, 4))}</span>`;
    const extra = LT.mode === 'scan' ? `<label class="chk" style="display:flex;font-size:13px"><input type="checkbox" data-a="doc" ${it.doc ? 'checked' : ''}> Document look</label><button class="tool" data-a="rot" aria-label="Rotate">⟳</button>` : '';
    return `<div class="li" data-k="${k}">${pic}<span class="nm">${esc(it.name)}<br><small>${it.file ? fmtSize(it.file.size) : it.c ? it.c.width + ' × ' + it.c.height : ''}</small></span>${extra}<button class="tool" data-a="up" aria-label="Move up">▲</button><button class="tool" data-a="dn" aria-label="Move down">▼</button><button class="tool" data-a="del" aria-label="Remove">✕</button></div>`;
  }).join('');
}
$('#listRows').addEventListener('click', e => {
  const row = e.target.closest('.li[data-k]'); const a = e.target.closest('[data-a]')?.dataset.a; if (!row || !a) return;
  const k = +row.dataset.k, L = LT.items;
  if (a === 'up' && k > 0) [L[k - 1], L[k]] = [L[k], L[k - 1]];
  else if (a === 'dn' && k < L.length - 1) [L[k + 1], L[k]] = [L[k], L[k + 1]];
  else if (a === 'del') L.splice(k, 1);
  else if (a === 'rot') { L[k].rot = (L[k].rot + 90) % 360; scanProcess(L[k]); }
  else if (a === 'doc') { L[k].doc = e.target.checked; scanProcess(L[k]); }
  else return;
  renderList();
});
async function ltCombine() {
  if (LT.items.length < 1) return toast('Add some files first.');
  const b = busy('Combining…'); let bytes;
  try {
    await need('pdflib');
    const L = window.PDFLib;
    const doc = await L.PDFDocument.create();
    for (let k = 0; k < LT.items.length; k++) {
      const it = LT.items[k];
      b.set(`Adding ${k + 1} of ${LT.items.length}…`);
      if (it.kind === 'pdf') {
        let src;
        try { src = await L.PDFDocument.load(await it.file.arrayBuffer()); }
        catch (e) { throw new Error(it.name + ' is locked or damaged, so it can’t be combined.'); }
        (await doc.copyPages(src, src.getPageIndices())).forEach(p => doc.addPage(p));
      } else {
        const c = drawToCanvas(await toDrawable(it.file), 2400, '#fff');
        const one = await L.PDFDocument.load(await imagesToPdf([c]));
        (await doc.copyPages(one, [0])).forEach(p => doc.addPage(p));
      }
    }
    bytes = await doc.save();
  } finally { b.done(); }
  leaveGuard = null;
  await openPdf(bytes, 'Combined.pdf');
  unsavedGuard('The combined PDF hasn’t been saved yet.');
  toast('Combined. Tap Save PDF to keep it.');
}
async function openCombine(withCurrent) {
  let cur = null;
  if (withCurrent) { const b = busy('Getting ready…'); try { cur = new File([await bakedBytes()], P.name, { type: 'application/pdf' }); } finally { b.done(); } }
  openList('combine');
  if (cur) addListFiles([cur]);
  ltAdd();
}
async function ltBatch() {
  if (!LT.items.length) return toast('Add some photos first.');
  const pk = $('#bPreset').value, P0 = PRESETS[pk];
  const fit = $('#bFit').value, fmt = $('#bFmt').value, q = +$('#bQ').value / 100;
  const W = pk === 'custom' ? Math.max(100, Math.min(8000, +$('#bW').value || 2000)) : P0.w, H = pk === 'custom' ? Math.max(100, Math.min(8000, +$('#bH').value || 2000)) : P0.h;
  const prog = $('#bProg'); prog.hidden = false;
  const b = busy('Converting photos…');
  const outs = [];
  try {
    const many = LT.items.length > 1;
    if (many) await need('zip');
    for (let k = 0; k < LT.items.length; k++) {
      const it = LT.items[k];
      b.set(`Photo ${k + 1} of ${LT.items.length}…`);
      prog.firstChild.style.width = (k / LT.items.length * 100) + '%';
      const img = await toDrawable(it.file);
      const iw = natW(img), ih = natH(img);
      let c = document.createElement('canvas'), x;
      if (pk === 'original' || pk === 'long2000') {
        const k2 = pk === 'long2000' ? Math.min(1, 2000 / Math.max(iw, ih)) : 1;
        c.width = Math.round(iw * k2); c.height = Math.round(ih * k2);
        x = c.getContext('2d'); if (fmt === 'jpg') { x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); }
        x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, c.width, c.height);
      } else {
        c.width = W; c.height = H; x = c.getContext('2d');
        x.fillStyle = '#fff'; x.fillRect(0, 0, W, H); x.imageSmoothingQuality = 'high';
        const s = fit === 'fill' ? Math.max(W / iw, H / ih) : Math.min(W / iw, H / ih);
        const dw = iw * s, dh = ih * s;
        x.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      }
      const blob = await canvasBlob(c, fmt === 'png' ? 'image/png' : 'image/jpeg', q);
      outs.push({ name: baseName(it.name) + (P0.tag ? '-' + P0.tag : '') + '.' + fmt, blob });
      await sleep(10);
    }
    prog.firstChild.style.width = '100%';
  } finally { b.done(); }
  if (outs.length === 1) return saveFile(outs[0].name, outs[0].blob);
  const zb = busy('Packing ZIP…'); let zipBlob;
  try {
    const zip = new window.JSZip(); const used = new Set();
    outs.forEach(o => { let n = o.name, i = 2; while (used.has(n)) n = baseName(o.name) + ` (${i++}).` + extOf(o.name); used.add(n); zip.file(n, o.blob); });
    zipBlob = await zip.generateAsync({ type: 'blob' });
  } finally { zb.done(); }
  await saveFile(`photos${P0.tag ? '-' + P0.tag : ''}.zip`, zipBlob);
}
// scan
async function scanAdd(input) {
  const files = await pickFiles(input, { multiple: input === '#multiIn', accept: 'image/*,.heic,.heif' });
  if (!files.length) return;
  const b = busy('Adding page…');
  try {
    for (const f of files) {
      const raw = drawToCanvas(await toDrawable(f), 2200, '#fff');
      const it = { raw, rot: 0, doc: true, name: 'Page ' + (LT.items.length + 1), kind: 'img' };
      scanProcess(it);
      LT.items.push(it);
    }
  } finally { b.done(); }
  LT.items.forEach((it, k) => { it.name = 'Page ' + (k + 1); });
  renderList();
}
function scanProcess(it) {
  let c = it.rot ? rotateCanvas(it.raw, it.rot) : copyCanvas(it.raw);
  if (it.doc) c = docLook(c);
  it.c = c;
  it.thumb = drawToCanvas(c, 120, '#fff').toDataURL('image/jpeg', 0.7);
}
async function scanPdf() {
  if (!LT.items.length) return toast('Scan a page first.');
  const b = busy('Making PDF…'); let bytes;
  try { bytes = await imagesToPdf(LT.items.map(i => i.c)); } finally { b.done(); }
  await saveFile('Scan ' + new Date().toLocaleDateString().replace(/\//g, '-') + '.pdf', bytes);
}
async function scanBlobs() {
  const blobs = [];
  for (const it of LT.items) blobs.push(await canvasBlob(drawToCanvas(it.c, 2000, '#fff'), 'image/jpeg', 0.88));
  return blobs;
}
async function scanTexts() {
  if (!LT.items.length) { toast('Scan a page first.'); return null; }
  return readTextFromImages(await scanBlobs());
}
async function scanOcr() {
  if (!LT.items.length) { toast('Scan a page first.'); return; }
  const blobs = await scanBlobs(); const t = await readTextFromImages(blobs); if (t) showTextResult(t, null, blobs);
}
async function scanWord() {
  const t = await scanTexts(); if (!t) return;
  leaveGuard = null;
  await openWord(t.map(textToHtml).join('<hr class="pb">'), 'Scan.docx', true);
  toast('Here’s the text from your scan, ready to edit.');
}

// ---------- spreadsheets ----------
const SH = { wb: null, name: '', idx: 0, dirty: new Set(), truncated: false };
$('#sheetBar').innerHTML = `<button class="btn pri sm" data-s="xlsx">Save XLSX</button><button class="btn sm" data-s="csv">Save CSV</button><button class="btn sm" data-s="pdf">Save PDF</button><button class="btn sm" data-s="print">${PRINT_ICO} Print</button><button class="tool" data-s="word">Put in a document</button><span class="sep"></span><button class="tool" data-s="addrow">Add row</button>`;
$('#sheetBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const fn = { xlsx: shSaveX, csv: shSaveCsv, pdf: shSavePdf, print: () => printFlow(SH.name, shPdfBlob), word: shWord, addrow: shAddRow }[b.dataset.s];
  fn && Promise.resolve(fn()).catch(fail);
});
async function openSheet(file) {
  const b = busy('Opening spreadsheet…');
  try {
    await need('xlsx');
    const ext = extOf(file.name);
    SH.wb = (ext === 'csv' || ext === 'tsv') ? window.XLSX.read(await file.text(), { type: 'string', raw: true, FS: ext === 'tsv' ? '\t' : undefined }) : window.XLSX.read(await readBuf(file), { type: 'array' });
    SH.name = file.name; SH.idx = 0; SH.dirty = new Set();
    show('sheet', file.name);
    leaveGuard = () => !SH.dirty.size || dialog({ title: 'Leave without saving?', text: 'Your changes to this spreadsheet haven’t been saved yet.', acts: [{ label: 'Stay', value: false }, { label: 'Leave', pri: 1, value: true }] });
    shTabs(); shRender();
  } finally { b.done(); }
}
function shTabs() {
  const t = $('#sheetTabs');
  t.innerHTML = SH.wb.SheetNames.length > 1 ? SH.wb.SheetNames.map((n, i) => `<button class="tool${i === SH.idx ? ' on' : ''}" data-i="${i}">${esc(n)}</button>`).join('') : '';
}
$('#sheetTabs').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; shCommit(); SH.idx = +b.dataset.i; shTabs(); shRender(); });
const colName = n => { let s = ''; n++; while (n) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - m - 1) / 26; } return s; };
function shRows() { const ws = SH.wb.Sheets[SH.wb.SheetNames[SH.idx]]; return window.XLSX.utils.sheet_to_json(ws, { header: 1, raw: false, defval: '' }); }
function shRender() {
  const rows = shRows();
  const MAXR = 2000, MAXC = 60;
  const nc = Math.min(MAXC, Math.max(1, ...rows.slice(0, MAXR).map(r => r.length)));
  SH.truncated = rows.length > MAXR || rows.some(r => r.length > MAXC);
  const tb = $('#sheet');
  const head = '<tr><th></th>' + Array.from({ length: nc }, (_, i) => `<th>${colName(i)}</th>`).join('') + '</tr>';
  const body = rows.slice(0, MAXR).map((r, ri) => `<tr><th>${ri + 1}</th>` + Array.from({ length: nc }, (_, ci) => `<td>${esc(r[ci] ?? '')}</td>`).join('') + '</tr>').join('');
  tb.innerHTML = head + (body || `<tr><th>1</th>${'<td></td>'.repeat(nc)}</tr>`);
  $('#sheetHint').textContent = SH.truncated ? `Showing the first ${MAXR} rows and ${MAXC} columns. This sheet is too big to edit here, but you can still save it in other formats.` : `${rows.length} rows. Tap a cell to change it, then press Enter. Changed sheets lose their formulas and colors when saved.`;
}
// Editing a cell: tapping it puts a normal text box in the cell. Enter moves down, Tab moves right, Esc undoes.
let shEd = null;
function shEdit(td) {
  if (SH.truncated) return toast('This sheet is too big to edit here.');
  if (!td || td.tagName !== 'TD') return;
  if (shEd && shEd.td === td) return;
  shDone();
  const old = td.textContent, inp = document.createElement('input');
  inp.type = 'text'; inp.className = 'cellin'; inp.value = old; inp.setAttribute('aria-label', 'Cell'); inp.autocomplete = 'off';
  inp.style.width = Math.max(td.offsetWidth - 2, 60) + 'px';
  td.textContent = ''; td.appendChild(inp); td.classList.add('editing');
  shEd = { td, inp, old };
  inp.addEventListener('blur', () => shDone());
  inp.addEventListener('keydown', e => {
    if (e.key === 'Escape') { inp.value = old; shDone(); e.preventDefault(); return; }
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault(); const tr = td.parentElement, ci = td.cellIndex;
      const next = e.key === 'Tab' ? (td.nextElementSibling || (tr.nextElementSibling && tr.nextElementSibling.cells[1])) : (tr.nextElementSibling && tr.nextElementSibling.cells[ci]);
      shDone(); if (next) shEdit(next);
    }
  });
  inp.focus(); try { inp.select(); } catch (e) { }
}
function shDone() {
  if (!shEd) return; const { td, inp, old } = shEd; shEd = null;
  const v = inp.value; td.classList.remove('editing'); td.textContent = v;
  if (v !== old) SH.dirty.add(SH.idx);
}
$('#sheet').addEventListener('click', e => { const td = e.target.closest('td'); if (td && !e.target.closest('input')) shEdit(td); });
function shCommit() {
  shDone();
  if (!SH.dirty.has(SH.idx) || SH.truncated) return;
  const aoa = [...$('#sheet').rows].slice(1).map(tr => [...tr.cells].slice(1).map(td => { const v = td.textContent; return v !== '' && !isNaN(v) && /^-?\d/.test(v.trim()) && !/^0\d/.test(v.trim()) ? +v : v; }));
  while (aoa.length && aoa[aoa.length - 1].every(v => v === '')) aoa.pop();
  SH.wb.Sheets[SH.wb.SheetNames[SH.idx]] = window.XLSX.utils.aoa_to_sheet(aoa);
}
function shAddRow() {
  if (SH.truncated) return toast('This sheet is too big to edit here.');
  const tb = $('#sheet'); const nc = tb.rows[0].cells.length - 1;
  shDone(); const tr = tb.insertRow(); tr.innerHTML = `<th>${tb.rows.length - 1}</th>` + '<td></td>'.repeat(nc);
  SH.dirty.add(SH.idx); tr.scrollIntoView({ block: 'nearest' }); shEdit(tr.cells[1]);
}
async function shSaveX() { shCommit(); const out = window.XLSX.write(SH.wb, { type: 'array', bookType: 'xlsx' }); if (await saveFile(baseName(SH.name) + '.xlsx', new Uint8Array(out))) SH.dirty.clear(); }
async function shSaveCsv() { shCommit(); const csv = window.XLSX.utils.sheet_to_csv(SH.wb.Sheets[SH.wb.SheetNames[SH.idx]]); const nm = SH.wb.SheetNames.length > 1 ? `${baseName(SH.name)} - ${SH.wb.SheetNames[SH.idx]}.csv` : baseName(SH.name) + '.csv'; if (await saveFile(nm, '﻿' + csv)) SH.dirty.clear(); }
function shTableHtml(limit = 500) {
  shCommit();
  const rows = shRows().slice(0, limit);
  const nc = Math.max(1, ...rows.map(r => r.length));
  return '<table>' + rows.map((r, i) => '<tr>' + Array.from({ length: nc }, (_, c) => i === 0 ? `<td><b>${esc(r[c] ?? '')}</b></td>` : `<td>${esc(r[c] ?? '')}</td>`).join('') + '</tr>').join('') + '</table>';
}
async function shPdfBlob() {
  shCommit(); await need('pdfmake');
  let rows = shRows().slice(0, 2000);
  const nc = Math.max(1, ...rows.map(r => r.length));
  rows = rows.map(r => Array.from({ length: nc }, (_, c) => String(r[c] ?? '')));
  while (rows.length > 1 && rows[rows.length - 1].every(v => v === '')) rows.pop();
  if (!rows.length) rows = [Array(nc).fill('')];
  // how wide each column wants to be (in characters), long text capped so it wraps instead
  const want = Array.from({ length: nc }, (_, c) => Math.min(40, Math.max(3, ...rows.slice(0, 300).map(r => r[c].length))));
  const PAD = 5, CW = 0.6; // CW: average letter width as a share of the font size (bold header included)
  // Short columns (IDs, names, dates) keep their full width so words never split; long text columns share the
  // rest and wrap. Portrait when that fits at a readable size, otherwise landscape; the text shrinks down to 6 pt.
  const head = Array.from({ length: nc }, (_, c) => Math.max(3, Math.min(14, ...rows[0][c].split(/\s+/).map(x => x.length))));
  const plan = (pageW, fs, squeeze) => {
    const avail = pageW - nc * PAD, nat = want.map(w => w * fs * CW + 2);
    if (nat.reduce((a, b) => a + b, 0) <= avail) { const k = avail / nat.reduce((a, b) => a + b, 0); return nat.map(w => w * k); }
    if (!squeeze) return null;
    const short = want.map(w => w <= 14), fixed = nat.reduce((a, w, i) => a + (short[i] ? w : 0), 0);
    const longW = want.reduce((a, w, i) => a + (short[i] ? 0 : w), 0), rest = avail - fixed;
    if (!longW) return null;
    const out = want.map((w, i) => short[i] ? nat[i] : rest * w / longW);
    // every long column must still fit its longest header word and about 10 letters, or it's too squeezed
    return out.every((w, i) => short[i] || w >= Math.max(head[i], 10) * fs * CW + 2) ? out : null;
  };
  let land = false, fs = 9, widths = plan(540, 9, false);
  if (!widths) { land = true; for (fs = 9; fs >= 6 && !(widths = plan(720, fs, true)); fs -= 0.5); }
  if (!widths) { fs = 6; const avail = 720 - nc * PAD, sum = want.reduce((a, b) => a + b, 0); widths = want.map(w => avail * w / sum); }
  const body = rows.map((r, i) => r.map(v => ({ text: v, bold: i === 0 })));
  const dd = {
    pageSize: 'LETTER', pageOrientation: land ? 'landscape' : 'portrait', pageMargins: [36, 36, 36, 36],
    defaultStyle: { fontSize: fs, lineHeight: 1.1 },
    content: [{ table: { headerRows: rows.length > 1 ? 1 : 0, dontBreakRows: true, widths, body }, layout: { hLineWidth: () => 0.5, vLineWidth: () => 0.5, hLineColor: () => '#999', vLineColor: () => '#999', paddingLeft: () => 2, paddingRight: () => 2, paddingTop: () => 1.5, paddingBottom: () => 1.5 } }]
  };
  return new Promise((res, rej) => { try { window.pdfMake.createPdf(dd).getBlob(res); } catch (e) { rej(e); } });
}
async function shSavePdf() {
  const b = busy('Making PDF…'); let blob;
  try { blob = await shPdfBlob(); } finally { b.done(); }
  await saveFile(baseName(SH.name) + '.pdf', blob);
}
async function shWord() { leaveGuard = null; await openWord(shTableHtml(300), baseName(SH.name) + '.docx', true); }
// ---------- home and file router ----------
const TILE_ICONS = {
  doc: '<path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/>',
  tpl: '<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 9h16M9 9v11"/>',
  cam: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  merge: '<path d="M6 4v6l6 4 6-4V4M12 14v6"/>',
  shop: '<path d="M5 8h14l-1 12H6z"/><path d="M9 8a3 3 0 0 1 6 0"/>',
  heic: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 16l5-5 4 4 3-3 6 6"/>',
  shrink: '<path d="M4 14h6v6M20 10h-6V4M14 10l6-6M4 20l6-6"/>',
  ocr: '<path d="M4 7V4h3M17 4h3v3M20 17v3h-3M7 20H4v-3M8 9h8M8 12h8M8 15h5"/>',
  cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M4 7.5l8 4.5 8-4.5M12 12v9"/>',
  off: '<path d="M12 4v10M8 10l4 4 4-4"/><path d="M5 19h14"/>',
  label: '<rect x="5" y="2.5" width="14" height="19" rx="2"/><path d="M8 7h8M8 10h5M8 15v3M10 15v3M12.5 15v3M15 15v3"/>'
};
const TILES = [
  ['doc', 'New document', 'Write and save as DOCX or PDF', () => newWord()],
  ['label', 'Print a shipping label', 'Crops and sizes it for your label printer', () => labelPick(), 1],
  ['tpl', 'Templates', 'Invoice, packing slip, care card, letter', () => chooseTemplate()],
  ['cam', 'Scan with camera', 'Pages to PDF or DOCX', () => openList('scan')],
  ['merge', 'Combine PDFs', 'PDFs and pictures into one PDF', () => { openList('combine'); return ltAdd(); }],
  ['shop', 'Photos for your shop', 'Resize a batch of photos to JPG', () => openList('batch')],
  ['heic', 'HEIC photo to JPG', 'Convert phone photos in one step', () => heicQuick()],
  ['shrink', 'Shrink a file', 'Make a PDF or photo smaller', () => shrinkPick()],
  ['ocr', 'Picture to text', 'Pull the words from photos into a DOCX or PDF', () => ocrPick()],
  ['cube', 'Look inside a 3MF', 'See a print file’s model and plates', () => modelPick()],
  ['off', 'Get ready for no signal', 'Load everything now so it keeps working offline', () => prepareOffline(false)]
].filter(t => t[0] !== 'off' || PLATFORM !== 'native'); // the phone apps carry everything inside already
const TILE_COLORS = { doc: 'word', label: 'label', tpl: 'acc', cam: 'photo', merge: 'pdf', shop: 'photo', heic: 'photo', shrink: 'sheet', ocr: 'word', cube: 'd3', off: 'off' };
$('#tiles').innerHTML = TILES.map(([ic, t, s, , hot], i) => `<button class="tile${hot ? ' hot' : ''}" data-t="${i}" data-c="${TILE_COLORS[ic] || 'acc'}"><span class="ib"><svg viewBox="0 0 24 24" aria-hidden="true">${TILE_ICONS[ic]}</svg></span><strong>${esc(t)}</strong><span>${esc(s)}</span></button>`).join('');
{ const st = $('#toolCount'); if (st) st.textContent = String(TILES.length); }
$('#tiles').addEventListener('click', e => { const b = e.target.closest('.tile'); if (b) Promise.resolve(TILES[+b.dataset.t][3]()).catch(fail); });
$('#openBtn').onclick = async () => { const f = await pickFiles('#fileIn', { multiple: false, accept: $('#fileIn').dataset.accept || $('#fileIn').getAttribute('accept') }); if (f[0]) openFile(f[0]).catch(fail); };
$('#fileIn').dataset.accept = $('#fileIn').getAttribute('accept');
$('#homeBtn').onclick = () => goHome().catch(fail);
$('#topOpen').onclick = async () => { const f = await pickFiles('#fileIn', { accept: $('#fileIn').dataset.accept }); if (!f[0]) return; if (leaveGuard && !(await leaveGuard())) return; leaveGuard = null; openFile(f[0]).catch(fail); };

// One tap from home to a label: pick the label PDF or picture, then the print sizer opens on 4x6.
async function labelPick() {
  const f = (await pickFiles('#fileIn', { accept: '.pdf,application/pdf,image/*,.heic,.heif' }))[0];
  if (!f) return;
  await openFile(f);
  if (curView === 'pdf') return printFlow(P.name, async () => new Blob([await bakedBytes()], { type: 'application/pdf' }), { size: 'label' });
  if (curView === 'photo') return printFlow(PH.name, async () => new Blob([await imagesToPdf([drawToCanvas(pcv, 3000, '#fff')])], { type: 'application/pdf' }), { size: 'label' });
}

async function heicQuick() {
  const files = await pickFiles('#multiIn', { multiple: true, accept: 'image/*,.heic,.heif' });
  if (!files.length) return;
  if (files.length === 1) return openPhoto(files[0]);
  openList('batch');
  $('#bPreset').value = 'original'; $('#bPreset').onchange();
  addListFiles(files);
  toast('Tap “Convert and save” to get JPGs.');
}
async function shrinkPick() {
  const f = (await pickFiles('#fileIn', { accept: '.pdf,application/pdf,image/*,.heic,.heif' }))[0];
  if (!f) return;
  if (extOf(f.name) === 'pdf' || f.type === 'application/pdf') { await openFile(f); if (curView === 'pdf') await shrinkPdf(); }
  else { await openPhoto(f); toast('Pick a smaller size or lower quality on the right, then save.'); }
}
async function ocrPick() {
  const fs = await pickFiles('#fileIn', { multiple: true, accept: 'image/*,.heic,.heif,.pdf' });
  if (!fs.length) return;
  const pdf = fs.find(f => extOf(f.name) === 'pdf');
  if (pdf) { await openFile(pdf); if (curView === 'pdf') await ocrPdf(); return; }
  const blobs = [];
  for (const f of fs) blobs.push(isHeic(f) ? await heicToBlob(f) : f);
  const t = await readTextFromImages(blobs);
  if (t) showTextResult(t, null, blobs);
}

async function modelPick() {
  const f = (await pickFiles('#fileIn', { accept: '' }))[0]; // no filter: some iPhones grey out .3mf files when filtered
  if (!f) return;
  if (extOf(f.name) !== '3mf') return dialog({ title: 'Not a 3MF file', text: 'Pick a .3mf file, like a slicer project.', acts: [{ label: 'OK', pri: 1 }] });
  await openModel(f);
}
// Loads every part of the app now, so it keeps working if the signal drops while this page stays open
const OFF = { busy: false, done: false };
function offTile(title, sub) { const t = $('#tiles .tile[data-t="' + (TILES.length - 1) + '"]'); if (!t) return; t.querySelector('strong').textContent = title; t.querySelector('span').textContent = sub; }
async function prepareOffline(quiet) {
  if (OFF.busy) return;
  if (OFF.done && !quiet) return dialog({ title: 'Ready for no signal', text: IS_PREVIEW ? 'Everything is loaded. While this page stays open, every tool works without internet. Opening this preview again later needs internet for a moment.' : 'Everything is saved on this device, so every tool works without internet.', acts: [{ label: 'OK', pri: 1 }] });
  OFF.busy = true;
  const names = ['pdfjs', 'pdflib', 'mammoth', 'docx', 'pdfmake', 'xlsx', 'zip', 'purify', 'three', 'tess'];
  const b = quiet ? null : busy('Getting ready…');
  let failed = 0, reader = true;
  try {
    for (let i = 0; i < names.length; i++) {
      offTile('Getting ready…', `Loading part ${i + 1} of ${names.length + 1}`);
      b && b.set(`Loading part ${i + 1} of ${names.length + 1}…`);
      try { await need(names[i]); } catch (e) { failed++; }
    }
    offTile('Getting ready…', `Loading the text reader (${names.length + 1} of ${names.length + 1})`);
    b && b.set('Loading the on-device text reader…');
    try { await tessWorker(m => { if (b && m && m.status && /load/i.test(m.status)) b.set('Loading the on-device text reader… ' + Math.round((m.progress || 0) * 100) + '%'); }); } catch (e) { reader = false; }
  } finally { b && b.done(); OFF.busy = false; }
  try { localStorage.setItem('ud-offline', '1'); } catch (e) { }
  if (failed) { offTile('Get ready for no signal', 'Some parts didn’t load. Tap to try again.'); if (!quiet) toast('Some parts didn’t load. Check your internet and try again.'); return; }
  OFF.done = true;
  offTile('Ready for no signal', !IS_PREVIEW ? 'Every tool works offline on this device' : reader ? 'Every tool works offline while this stays open' : 'Works offline; the text reader isn’t in this preview');
  if (!quiet) dialog({ title: 'Ready for no signal', text: !IS_PREVIEW ? 'Everything is saved on this device, so every tool works without internet, even after you close it.' + (reader ? '' : ' The text reader didn’t load, so try again with internet to add it.') : 'Everything is loaded. While this page stays open, every tool works without internet.' + (reader ? '' : ' The text reader can’t load in this preview; the store version packs it inside the app.') + ' Opening this preview again later needs internet for a moment. From now on it gets ready by itself each time you open it.', acts: [{ label: 'OK', pri: 1 }] });
}

async function openFile(f) {
  const ext = extOf(f.name), type = f.type || '';
  if (ext === '3mf') return openModel(f);
  if (ext === 'pdf' || type === 'application/pdf') {
    const b = busy('Opening PDF…'); let bytes;
    try { bytes = new Uint8Array(await readBuf(f)); } finally { b.done(); }
    return openPdf(bytes, f.name);
  }
  if (ext === 'docx' || type.includes('wordprocessingml')) return openDocx(f);
  if (ext === 'doc') return dialog({ title: 'Older .doc file', text: 'This is the older .doc format, which this app can’t read. Open it in a word processor and save it as .docx or PDF, then open that here.', acts: [{ label: 'OK', pri: 1 }] });
  if (['xlsx', 'xls', 'ods', 'csv', 'tsv'].includes(ext)) return openSheet(f);
  if (ext === 'txt' || ext === 'md' || type === 'text/plain') return openWord(textToHtml(await f.text()), baseName(f.name) + '.docx', true);
  if (isImg(f) || ext === 'svg') return openPhoto(f);
  return dialog({ title: 'Can’t open this file', text: `“${f.name}” isn’t a kind of file this app knows. It opens PDF, DOCX, TXT, photos (JPG, PNG, WEBP, HEIC where the device supports it), SVG, XLSX, XLS, ODS, CSV and 3MF print files.`, acts: [{ label: 'OK', pri: 1 }] });
}

// drag and drop anywhere
let dragDepth = 0;
document.addEventListener('dragenter', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); dragDepth++; $('#drop').classList.add('over'); } });
document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').classList.remove('over'); } });
document.addEventListener('dragover', e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
document.addEventListener('drop', e => {
  const files = [...(e.dataTransfer?.files || [])]; if (!files.length) return;
  e.preventDefault(); dragDepth = 0; $('#drop').classList.remove('over');
  if (curView === 'list') return addListFiles(files);
  if (files.length > 1) {
    const allImg = files.every(isImg), anyPdf = files.some(f => extOf(f.name) === 'pdf');
    if (allImg && !anyPdf) { openList('batch'); return addListFiles(files); }
    openList('combine'); return addListFiles(files);
  }
  (async () => { if (leaveGuard && !(await leaveGuard())) return; leaveGuard = null; await openFile(files[0]); })().catch(fail);
});

// boot
show('home');
refreshResume();
bootIncoming();
try { if (PLATFORM !== 'native' && localStorage.getItem('ud-offline') === '1') setTimeout(() => prepareOffline(true).catch(() => { }), 2500); } catch (e) { }
// ---------- 3MF viewer (slicer project files and plain 3MF) ----------
const M = { name: '', zip: null, objs: new Map(), files: new Map(), items: [], plates: [], meta: {}, cur: 0, three: null };
$('#modelBar').innerHTML = `
<button class="tool" data-m="reset">Reset view</button>
<button class="tool" data-m="top">Top</button>
<button class="tool" data-m="front">Front</button>
<button class="tool" data-m="side">Side</button>
<span class="sep"></span>
<button class="btn sm" data-m="png">Save picture</button>`;
$('#modelBar').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  const fn = { reset: () => camView('iso'), top: () => camView('top'), front: () => camView('front'), side: () => camView('side'), png: modelPng }[b.dataset.m];
  fn && Promise.resolve(fn()).catch(fail);
});
const attrsOf = s => { const o = {}; s.replace(/([\w:]+)\s*=\s*"([^"]*)"/g, (_, k, v) => { o[k] = v; return ''; }); return o; };
const unxml = s => String(s || '').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
// one .model file → Map(id → {name, pos, idx, comps})
function parseModel(text) {
  const out = new Map();
  const parts = text.split(/<(?:\w+:)?object\b/).slice(1);
  for (const chunk of parts) {
    const head = attrsOf(chunk.slice(0, chunk.indexOf('>')));
    const end = chunk.search(/<\/(?:\w+:)?object>/);
    const body = end >= 0 ? chunk.slice(0, end) : chunk;
    const o = { id: head.id, name: unxml(head.name || ''), pos: null, idx: null, comps: [] };
    if (/<(?:\w+:)?vertex\b/.test(body)) {
      const v = [];
      const reV = /<(?:\w+:)?vertex\s+x="([^"]*)"\s+y="([^"]*)"\s+z="([^"]*)"/g; let m;
      while ((m = reV.exec(body))) v.push(+m[1], +m[2], +m[3]);
      if (!v.length) body.replace(/<(?:\w+:)?vertex\s([^>]*)>/g, (_, a) => { const t = attrsOf(a); v.push(+t.x, +t.y, +t.z); return ''; });
      const t = [];
      const reT = /<(?:\w+:)?triangle\s+v1="(\d+)"\s+v2="(\d+)"\s+v3="(\d+)"/g;
      while ((m = reT.exec(body))) t.push(+m[1], +m[2], +m[3]);
      if (!t.length) body.replace(/<(?:\w+:)?triangle\s([^>]*)>/g, (_, a) => { const x = attrsOf(a); t.push(+x.v1, +x.v2, +x.v3); return ''; });
      o.pos = new Float32Array(v); o.idx = new Uint32Array(t);
    }
    body.replace(/<(?:\w+:)?component\s([^>]*)>/g, (_, a) => { const x = attrsOf(a); o.comps.push({ id: x.objectid, path: x['p:path'] || x.path || null, tf: x.transform || null }); return ''; });
    out.set(o.id, o);
  }
  return out;
}
function tfMatrix(tf) {
  const T = window.THREE, m = new T.Matrix4();
  if (!tf) return m;
  const v = tf.trim().split(/\s+/).map(Number);
  if (v.length !== 12) return m;
  m.set(v[0], v[3], v[6], v[9], v[1], v[4], v[7], v[10], v[2], v[5], v[8], v[11], 0, 0, 0, 1);
  return m;
}
async function modelFile(path) {
  path = path.replace(/^\//, '');
  if (!M.files.has(path)) {
    const f = M.zip.file(path) || M.zip.file(Object.keys(M.zip.files).find(k => k.toLowerCase() === path.toLowerCase()) || '');
    M.files.set(path, f ? parseModel(await f.async('string')) : new Map());
  }
  return M.files.get(path);
}
// gathers the meshes of one object, following components into other files
async function collect(path, id, mat, out, depth = 0) {
  if (depth > 8) return;
  const o = (await modelFile(path)).get(id); if (!o) return;
  if (o.pos && o.idx && o.idx.length) out.push({ o, mat });
  for (const c of o.comps) await collect(c.path || path, c.id, mat.clone().multiply(tfMatrix(c.tf)), out, depth + 1);
}
async function readText(path) { const f = M.zip.file(path); return f ? f.async('string') : ''; }
const PICS = new Map();
async function readPic(path) { const f = M.zip.file(path); if (!f) return ''; const b = new Blob([await f.async('uint8array')], { type: 'image/png' }); const u = URL.createObjectURL(b); PICS.set(u, b); return u; }

async function openModel(file) {
  const b = busy('Opening 3D file…');
  try {
    await need('zip');
    let zip;
    try { zip = await window.JSZip.loadAsync(await readBuf(file)); }
    catch (e) { throw new Error('This 3MF file is damaged or isn’t really a 3MF.'); }
    modelCleanup();
    Object.assign(M, { name: file.name, zip, objs: new Map(), files: new Map(), items: [], plates: [], meta: {}, cur: 0 });
    // root model from the package relationships
    let root = '3D/3dmodel.model';
    const rels = await readText('_rels/.rels');
    const rm = rels.match(/Target="([^"]+\.model)"/i); if (rm) root = rm[1].replace(/^\//, '');
    b.set('Reading the model…');
    const top = await modelFile(root);
    const rootText = await readText(root);
    const build = rootText.slice(rootText.search(/<(?:\w+:)?build\b/));
    build.replace(/<(?:\w+:)?item\s([^>]*)>/g, (_, a) => { const x = attrsOf(a); M.items.push({ id: x.objectid, path: x['p:path'] || root, tf: x.transform, printable: x.printable !== '0' }); return ''; });
    if (!M.items.length) top.forEach((o, id) => M.items.push({ id, path: root, tf: null, printable: true }));
    top.forEach((o, id) => M.objs.set(id, { name: o.name }));
    // Bambu Studio extras: plates, names, colours, print estimates
    const ms = await readText('Metadata/model_settings.config');
    if (ms) {
      ms.replace(/<object\s+id="([^"]+)"[^>]*>([\s\S]*?)<\/object>/g, (_, id, body) => {
        const o = M.objs.get(id) || {}; const nm = body.match(/key="name"\s+value="([^"]*)"/); const ex = body.match(/key="extruder"\s+value="([^"]*)"/);
        if (nm) o.name = unxml(nm[1]); if (ex) o.ext = +ex[1]; M.objs.set(id, o); return '';
      });
      ms.replace(/<plate>([\s\S]*?)<\/plate>/g, (_, body) => {
        const num = +(body.match(/key="plater_id"\s+value="(\d+)"/) || [])[1] || M.plates.length + 1;
        const name = unxml((body.match(/key="plater_name"\s+value="([^"]*)"/) || [])[1] || '');
        const ids = new Set(); body.replace(/key="object_id"\s+value="([^"]+)"/g, (_, i) => { ids.add(i); return ''; });
        M.plates.push({ num, name, ids }); return '';
      });
    }
    try { const ps = JSON.parse(await readText('Metadata/project_settings.config') || '{}'); M.meta.colors = ps.filament_colour || []; M.meta.types = ps.filament_type || []; M.meta.printer = ps.printer_model || (Array.isArray(ps.printer_settings_id) ? ps.printer_settings_id[0] : ps.printer_settings_id) || ''; } catch (e) { M.meta.colors = []; M.meta.types = []; }
    const si = await readText('Metadata/slice_info.config');
    if (si) si.replace(/<plate>([\s\S]*?)<\/plate>/g, (_, body) => {
      const idx = +(body.match(/key="index"\s+value="(\d+)"/) || [])[1];
      const p = M.plates.find(x => x.num === idx) || (M.plates.push({ num: idx, name: '', ids: new Set() }), M.plates[M.plates.length - 1]);
      p.secs = +(body.match(/key="prediction"\s+value="([\d.]+)"/) || [])[1] || 0;
      p.grams = +(body.match(/key="weight"\s+value="([\d.]+)"/) || [])[1] || 0;
      return '';
    });
    if (!M.plates.length) { const pics = Object.keys(zip.files).filter(k => /^Metadata\/plate_\d+\.png$/i.test(k)); pics.forEach(k => M.plates.push({ num: +k.match(/(\d+)/)[1], name: '', ids: new Set() })); }
    M.plates.sort((a, b2) => a.num - b2.num);
    for (const p of M.plates) p.pic = await readPic(`Metadata/plate_${p.num}.png`);
    M.thumb = await readPic('Metadata/thumbnail.png') || await readPic('Thumbnails/thumbnail.png') || (M.plates[0] && M.plates[0].pic) || '';
    show('model', file.name);
    leaveGuard = null;
    b.set('Drawing the model…');
    await sleep(30);
    const ok = await draw3d(M.plates.length > 1 ? M.plates[0].num : 0);
    buildModelSide(ok);
  } finally { b.done(); }
}
function modelCleanup() {
  PICS.forEach((b, u) => URL.revokeObjectURL(u)); PICS.clear();
  if (M.three) { M.three.ro.disconnect(); if (M.three.group) { M.three.group.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); }); M.three.scene.remove(M.three.group); M.three.group = null; } }
}
const fmtTime = s => { s = Math.round(s); const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60); return h ? `${h} h ${m} min` : `${m} min`; };
function buildModelSide(ok) {
  const s = $('#modelSide');
  const plates = M.plates.length > 1 ? `<h3>Plates</h3><div class="plates">${['<button data-pl="0"' + (M.cur === 0 ? ' class="on"' : '') + '>' + (M.thumb ? `<img src="${M.thumb}" alt="">` : '') + 'All plates</button>'].concat(M.plates.map(p => `<button data-pl="${p.num}"${M.cur === p.num ? ' class="on"' : ''}>${p.pic ? `<img src="${p.pic}" alt="">` : ''}${esc(p.name || 'Plate ' + p.num)}</button>`)).join('')}</div>`
    : (M.thumb ? `<img src="${M.thumb}" alt="Picture saved in the file" style="width:100%;border-radius:10px;background:light-dark(#f3f4f5,#1e2023)">` : '');
  const cur = M.plates.find(p => p.num === M.cur);
  const est = cur && (cur.secs || cur.grams) ? `<p>Print estimate: ${cur.secs ? fmtTime(cur.secs) : ''}${cur.secs && cur.grams ? ' · ' : ''}${cur.grams ? cur.grams.toFixed(1) + ' g' : ''}</p>` : '';
  const used = new Set(); (M.three ? M.three.shownIds : []).forEach(id => { const e = M.objs.get(id) && M.objs.get(id).ext; if (e) used.add(e); });
  const chips = M.meta.colors.length ? `<h3>Filaments</h3><div class="chips">${M.meta.colors.map((c, i) => `<span${used.size && !used.has(i + 1) ? ' style="opacity:.45"' : ''}><i style="background:${/^#[0-9a-f]{6,8}$/i.test(c) ? c : '#999'}"></i>${i + 1}${M.meta.types[i] ? ' ' + esc(M.meta.types[i]) : ''}</span>`).join('')}</div>` : '';
  const names = M.three ? M.three.shownIds.map(id => (M.objs.get(id) || {}).name || 'Object ' + id) : [];
  const size = M.three && M.three.size ? `<p>Size: ${M.three.size.map(v => v.toFixed(1)).join(' × ')} mm (W × D × H)</p>` : '';
  s.innerHTML = `<h3>${esc(M.name)}</h3>${M.meta.printer ? `<p>Made for: ${esc(M.meta.printer)}</p>` : ''}
  ${ok ? '' : '<p>This device couldn’t draw the 3D model, so you’re seeing the picture saved in the file.</p>'}
  ${size}${est}${plates}${chips}
  ${names.length ? `<h3>Objects (${names.length})</h3><p>${names.slice(0, 40).map(esc).join('<br>')}${names.length > 40 ? '<br>…and ' + (names.length - 40) + ' more' : ''}</p>` : ''}
  <p class="hint">View only. To change the model or print it, open the file in your slicer.</p>`;
}
$('#modelSide').addEventListener('click', e => {
  const b = e.target.closest('[data-pl]'); if (!b) return;
  draw3d(+b.dataset.pl).then(ok => buildModelSide(ok)).catch(fail);
});
async function draw3d(plate) {
  M.cur = plate;
  const cv = $('#mcv');
  try { await need('three'); } catch (e) { return false; }
  const T = window.THREE;
  if (!M.three) {
    let renderer;
    try { renderer = new T.WebGLRenderer({ canvas: cv, antialias: true, preserveDrawingBuffer: true }); } catch (e) { $('#mhint').textContent = ''; return false; }
    const scene = new T.Scene();
    const cam = new T.PerspectiveCamera(35, 1, 0.1, 100000);
    scene.add(new T.HemisphereLight(0xffffff, 0x8a8f99, 0.85));
    const sun = new T.DirectionalLight(0xffffff, 0.9); sun.position.set(1, 2, 1.5); scene.add(sun);
    const fill = new T.DirectionalLight(0xffffff, 0.35); fill.position.set(-1.5, 0.5, -1); scene.add(fill);
    const st = { renderer, scene, cam, group: null, grid: null, target: new T.Vector3(), r: 100, th: 0.8, ph: 1.0, shownIds: [] };
    st.render = () => {
      const th = document.documentElement.dataset.theme; const dark = th ? th === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
      renderer.setClearColor(dark ? 0x141517 : 0xe9eaec, 1);
      cam.position.set(st.target.x + st.r * Math.sin(st.ph) * Math.sin(st.th), st.target.y + st.r * Math.cos(st.ph), st.target.z + st.r * Math.sin(st.ph) * Math.cos(st.th));
      cam.lookAt(st.target); renderer.render(scene, cam);
    };
    st.ro = new ResizeObserver(() => { const w = cv.clientWidth, h = cv.clientHeight; if (!w || !h) return; renderer.setPixelRatio(Math.min(2, devicePixelRatio || 1)); renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); st.render(); });
    st.ro.observe(cv);
    wireOrbit(cv, st);
    M.three = st;
  } else M.three.ro.observe(cv);
  const st = M.three;
  if (st.group) { st.group.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); }); st.scene.remove(st.group); }
  if (st.grid) { st.scene.remove(st.grid); st.grid.geometry.dispose(); }
  const p = M.plates.find(x => x.num === plate);
  const items = M.items.filter(it => !p || !p.ids.size || p.ids.has(it.id));
  const group = new T.Group(); group.rotation.x = -Math.PI / 2; // 3MF is Z-up
  let tris = 0; st.shownIds = [];
  for (const it of items) {
    const parts = []; await collect(it.path, it.id, tfMatrix(it.tf), parts);
    if (parts.length) st.shownIds.push(it.id);
    const ext = (M.objs.get(it.id) || {}).ext || 1;
    const col = /^#[0-9a-f]{6}/i.test(M.meta.colors[ext - 1] || '') ? M.meta.colors[ext - 1].slice(0, 7) : '#ff7a3d';
    for (const pt of parts) {
      tris += pt.o.idx.length / 3;
      let g = new T.BufferGeometry();
      g.setAttribute('position', new T.BufferAttribute(pt.o.pos, 3));
      g.setIndex(new T.BufferAttribute(pt.o.idx, 1));
      if (pt.o.idx.length / 3 < 1500000) g = g.toNonIndexed();
      g.computeVertexNormals();
      const c = new T.Color(col); const hsl = {}; c.getHSL(hsl); if (hsl.l > 0.92) c.setHSL(hsl.h, hsl.s, 0.85);
      const mesh = new T.Mesh(g, new T.MeshStandardMaterial({ color: c, roughness: 0.62, metalness: 0.05 }));
      mesh.applyMatrix4(pt.mat);
      group.add(mesh);
    }
    if (tris > 6000000) { toast('This file is very big, so only part of it is shown.'); break; }
  }
  st.scene.add(group); st.group = group;
  const box = new T.Box3().setFromObject(group);
  if (box.isEmpty()) { st.size = null; st.render(); return true; }
  const size = box.getSize(new T.Vector3()); const ctr = box.getCenter(new T.Vector3());
  st.size = [size.x, size.z, size.y];
  const span = Math.max(size.x, size.y, size.z) || 10;
  const grid = new T.GridHelper(Math.ceil(span * 1.6 / 10) * 10, Math.max(4, Math.ceil(span * 1.6 / 10)), 0x9aa0a6, 0xbfc4c9);
  grid.position.set(ctr.x, box.min.y - 0.01, ctr.z); grid.material.transparent = true; grid.material.opacity = 0.5;
  st.scene.add(grid); st.grid = grid;
  st.home = { target: ctr.clone(), r: span * 2.1 };
  camView('iso');
  return true;
}
function camView(kind) {
  const st = M.three; if (!st || !st.home) return;
  st.target.copy(st.home.target); st.r = st.home.r;
  ({ iso: () => { st.th = 0.75; st.ph = 0.95; }, top: () => { st.th = 0; st.ph = 0.0001; }, front: () => { st.th = 0; st.ph = Math.PI / 2; }, side: () => { st.th = Math.PI / 2; st.ph = Math.PI / 2; } })[kind]();
  st.render();
}
function wireOrbit(el, st) {
  const pts = new Map(); let pinch = 0;
  el.addEventListener('pointerdown', e => { el.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch = Math.hypot(a[0] - b[0], a[1] - b[1]); } });
  el.addEventListener('pointermove', e => {
    if (!pts.has(e.pointerId)) return;
    const prev = pts.get(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size === 1) {
      st.th -= (e.clientX - prev[0]) * 0.008;
      st.ph = Math.max(0.0001, Math.min(Math.PI - 0.0001, st.ph - (e.clientY - prev[1]) * 0.008));
    } else if (pts.size === 2) {
      const [a, b] = [...pts.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
      if (pinch) st.r = Math.max(1, st.r * pinch / d); pinch = d;
    }
    st.render();
  });
  const up = e => { pts.delete(e.pointerId); pinch = 0; };
  el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  el.addEventListener('wheel', e => { e.preventDefault(); st.r = Math.max(1, st.r * Math.exp(e.deltaY * 0.0015)); st.render(); }, { passive: false });
  el.addEventListener('dblclick', () => camView('iso'));
}
async function modelPng() {
  let blob;
  if (M.three && M.three.group) { M.three.render(); blob = await canvasBlob($('#mcv'), 'image/png'); }
  else { const p = M.plates.find(x => x.num === M.cur) || M.plates[0]; const src = (p && p.pic) || M.thumb; blob = PICS.get(src); if (!blob) return toast('There’s no picture to save.'); }
  await saveFile(baseName(M.name) + (M.cur ? ' plate ' + M.cur : '') + '.png', blob);
}
// ---------- look and feel: animated background, 3D file stack, glowing tiles, floating dock ----------
// Runs only on the home screen; work screens get a still frame so editing stays smooth and saves battery.
var FXS = { view: 'home', start: null, stop: null, draw: null };
function fxView(v) {
  document.body.dataset.view = v;
  const d = document.getElementById('dock');
  if (d) d.querySelectorAll('[data-go]').forEach(b => { if (b.dataset.go === 'home' && v === 'home') b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  FXS.view = v;
  if (v === 'home') FXS.start && FXS.start(); else { FXS.stop && FXS.stop(); FXS.draw && FXS.draw(); }
}
(() => {
  const cv = document.getElementById('bg'), cx = cv && cv.getContext ? cv.getContext('2d') : null;
  const mq = q => { try { return typeof matchMedia === 'function' && matchMedia(q).matches; } catch (e) { return false; } };
  const still = mq('(prefers-reduced-motion: reduce)');
  const light = () => innerWidth < 700 || (navigator.hardwareConcurrency || 8) <= 4;
  const COLS = ['#ff4f6d', '#4d9cff', '#ff7ad9', '#34e29a', '#a77bff', '#ffb23e', '#39d9ff'];
  let W = 0, H = 0, t = 0, raf = 0, last = 0, run = false, px = 0, py = 0, tx = 0, ty = 0, sheets = [], dots = [];
  const hx = a => Math.max(0, Math.min(255, Math.round(a * 255))).toString(16).padStart(2, '0');
  const rnd = (a, b) => a + Math.random() * (b - a);
  function seed() {
    const n = light() ? 7 : 13;
    sheets = Array.from({ length: n }, (_, i) => ({ x: rnd(-1, 1), y: rnd(-.9, .5), z: rnd(.05, 1), r: rnd(0, 6.28), vr: rnd(-.35, .35), c: COLS[i % COLS.length], w: rnd(.75, 1.25) }));
    dots = Array.from({ length: light() ? 22 : 44 }, () => ({ x: rnd(-1, 1), z: Math.random(), s: rnd(.4, 1.8), c: COLS[Math.floor(Math.random() * COLS.length)] }));
  }
  function size() {
    if (!cx) return;
    const dpr = Math.min(light() ? 1.5 : 2, devicePixelRatio || 1);
    W = innerWidth; H = innerHeight;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    cx.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw();
  }
  // grid floor: x -1..1 across, z 0 (near) .. 1 (far)
  const hz = () => H * .6;
  function fl(x, z) { const f = 1 / (1 + z * 6); return [W / 2 + (x * W * 1.25 - px * 40) * f, hz() + (H * 1.06 - hz()) * f, f]; }
  function rr(x, y, w, h, r) { cx.beginPath(); cx.moveTo(x + r, y); cx.arcTo(x + w, y, x + w, y + h, r); cx.arcTo(x + w, y + h, x, y + h, r); cx.arcTo(x, y + h, x, y, r); cx.arcTo(x, y, x + w, y, r); cx.closePath(); }
  function draw() {
    if (!cx || !W) return;
    cx.clearRect(0, 0, W, H);
    const g = cx.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#04060c'); g.addColorStop(.55, '#080d19'); g.addColorStop(1, '#05070d');
    cx.fillStyle = g; cx.fillRect(0, 0, W, H);
    // two slow color glows
    const gl = (x, y, r, c, a) => { const q = cx.createRadialGradient(x, y, 0, x, y, r); q.addColorStop(0, c + hx(a)); q.addColorStop(1, c + '00'); cx.fillStyle = q; cx.fillRect(0, 0, W, H); };
    gl(W * (.22 + .06 * Math.sin(t * .13)) - px * 20, H * (.18 + .05 * Math.cos(t * .11)), Math.max(W, H) * .55, '#39d9ff', .2);
    gl(W * (.82 + .05 * Math.cos(t * .09)) - px * 30, H * (.32 + .06 * Math.sin(t * .12)), Math.max(W, H) * .5, '#8b6bff', .18);
    gl(W / 2, hz(), W * .7, '#39d9ff', .16);
    // floor
    const n = 18, off = (t * .045) % (1 / n);
    for (let i = 0; i <= n; i++) {
      const z = i / n - off; if (z < 0) continue;
      const a = fl(-1, z), b = fl(1, z), al = Math.max(0, 1 - z) * .5;
      cx.strokeStyle = (i % 6 === 0 ? '#8b6bff' : '#39d9ff') + hx(al); cx.lineWidth = Math.max(.5, a[2] * (i % 6 === 0 ? 2.6 : 1.2));
      cx.beginPath(); cx.moveTo(a[0], a[1]); cx.lineTo(b[0], b[1]); cx.stroke();
    }
    for (let k = -6; k <= 6; k++) {
      const x = k / 6, a = fl(x, 0), b = fl(x, 1), lg = cx.createLinearGradient(a[0], a[1], b[0], b[1]);
      lg.addColorStop(0, '#39d9ff' + hx(Math.abs(k) === 6 ? .7 : .38)); lg.addColorStop(1, '#39d9ff00');
      cx.strokeStyle = lg; cx.lineWidth = Math.abs(k) === 6 ? 2 : 1; cx.beginPath(); cx.moveTo(a[0], a[1]); cx.lineTo(b[0], b[1]); cx.stroke();
    }
    // floating documents, far ones first
    const sc = Math.min(1.25, Math.max(.6, Math.min(W, 1100) / 900));
    sheets.sort((a, b) => b.z - a.z);
    for (const s of sheets) {
      const f = 1 / (1 + s.z * 2.6), w = 92 * f * s.w * sc, h = w * 1.3;
      const x = W / 2 + (s.x * W * .62) * f - px * 60 * f, y = H * .42 + (s.y * H * .62) * f - py * 40 * f;
      const al = Math.min(1, (1 - s.z) * 1.6) * Math.min(1, s.z / .12) * .75;
      if (al <= .01) continue;
      const flip = Math.cos(s.r), ww = Math.max(2, Math.abs(flip) * w);
      cx.save(); cx.translate(x, y); cx.rotate(Math.sin(s.r * .7) * .25);
      rr(-ww / 2, -h / 2, ww, h, Math.min(10 * f * sc, ww / 2));
      cx.fillStyle = s.c + hx(al * .16); cx.fill();
      cx.strokeStyle = s.c + hx(al * .85); cx.lineWidth = 1.4; cx.stroke();
      if (Math.abs(flip) > .35) {
        cx.fillStyle = s.c + hx(al * .9); cx.fillRect(-ww * .32, -h * .34, ww * .4, Math.max(1.5, h * .05));
        cx.fillStyle = '#ffffff' + hx(al * .32);
        for (let l = 0; l < 3; l++) cx.fillRect(-ww * .32, -h * .18 + l * h * .11, ww * (l === 2 ? .4 : .64), Math.max(1, h * .03));
        cx.fillStyle = s.c + hx(al * .28); cx.fillRect(-ww * .32, h * .16, ww * .64, h * .2);
      }
      cx.restore();
    }
    // light specks
    for (const d of dots) {
      const z = ((d.z - t * .02) % 1 + 1) % 1, q = fl(d.x, z), yy = q[1] - H * .3 * (1 - z) * d.s;
      cx.fillStyle = d.c + hx((1 - z) * .55); cx.beginPath(); cx.arc(q[0], yy, Math.max(.6, q[2] * 2.6 * d.s), 0, 6.283); cx.fill();
    }
  }
  function step(dt) {
    t += dt;
    px += (tx - px) * Math.min(1, dt * 3); py += (ty - py) * Math.min(1, dt * 3);
    for (const s of sheets) {
      s.z -= dt * .028; s.r += dt * s.vr;
      if (s.z <= 0) { s.z = 1; s.x = rnd(-1, 1); s.y = rnd(-.9, .5); }
    }
  }
  function loop(ts) {
    raf = 0; if (!run) return;
    const gap = light() ? 42 : 33;
    if (!last) last = ts;
    if (ts - last >= gap) { step(Math.min(.1, (ts - last) / 1000)); last = ts; draw(); }
    raf = requestAnimationFrame(loop);
  }
  function start() { if (!cx || still || raf || document.hidden || FXS.view !== 'home') return; run = true; last = 0; raf = requestAnimationFrame(loop); }
  function stop() { run = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
  FXS.start = start; FXS.stop = stop; FXS.draw = draw;
  if (cx) {
    seed();
    let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(size, 120); });
    document.addEventListener('visibilitychange', () => document.hidden ? stop() : start());
    addEventListener('pointermove', e => { if (e.pointerType === 'touch') return; tx = e.clientX / Math.max(1, W) * 2 - 1; ty = e.clientY / Math.max(1, H) * 2 - 1; }, { passive: true });
    size(); start();
  }

  // 3D file stack follows the pointer
  const hero = document.getElementById('drop'), stack = document.getElementById('stack');
  if (hero && stack && !still) {
    hero.addEventListener('pointermove', e => {
      if (e.pointerType === 'touch') return;
      const r = hero.getBoundingClientRect(), x = (e.clientX - r.left) / r.width - .5, y = (e.clientY - r.top) / r.height - .5;
      stack.style.setProperty('--tx', (x * 26).toFixed(1) + 'deg'); stack.style.setProperty('--ty', (-y * 18).toFixed(1) + 'deg');
    });
    hero.addEventListener('pointerleave', () => { stack.style.setProperty('--tx', '0deg'); stack.style.setProperty('--ty', '0deg'); });
  }
  // a soft spotlight under the pointer on tiles and type buttons
  const spot = e => { const b = e.target.closest && e.target.closest('.tile,.subj'); if (!b) return; const r = b.getBoundingClientRect(); b.style.setProperty('--mx', (e.clientX - r.left) + 'px'); b.style.setProperty('--my', (e.clientY - r.top) + 'px'); };
  ['tiles', 'subjs'].forEach(id => { const el = document.getElementById(id); if (el) el.addEventListener('pointermove', spot, { passive: true }); });
})();

// Open-by-type buttons
const SUBJ_ACCEPT = {
  pdf: '.pdf,application/pdf',
  word: '.docx,.txt,.md,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain',
  photo: 'image/*,.heic,.heif,.svg',
  sheet: '.xlsx,.xls,.ods,.csv,.tsv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel'
};
$('#subjs').addEventListener('click', e => {
  const b = e.target.closest('.subj'); if (!b) return;
  const k = b.dataset.k;
  (async () => {
    if (k === 'd3') return modelPick();
    if (k === 'label') return labelPick();
    const f = (await pickFiles('#fileIn', { accept: SUBJ_ACCEPT[k] }))[0];
    if (f) await openFile(f);
  })().catch(fail);
});

// Floating dock
async function dockGuard(fn) { if (leaveGuard && !(await leaveGuard())) return; leaveGuard = null; return fn(); }
$('#dock').addEventListener('click', e => {
  const b = e.target.closest('[data-go]'); if (!b) return;
  const go = b.dataset.go;
  (async () => {
    if (go === 'home') return curView === 'home' ? window.scrollTo({ top: 0, behavior: 'smooth' }) : goHome();
    if (go === 'open') { const f = (await pickFiles('#fileIn', { accept: $('#fileIn').dataset.accept }))[0]; if (!f) return; return dockGuard(() => openFile(f)); }
    if (go === 'label') return dockGuard(() => labelPick());
    if (go === 'scan') return dockGuard(() => openList('scan'));
    if (go === 'tpl') return dockGuard(() => chooseTemplate());
  })().catch(fail);
});
fxView(curView);
/* ===== 8-store.js: About, privacy and open-source credits (store version) =====
   Everything here runs on the device. Nothing is sent anywhere.

   PRICING PLACEHOLDER (not live, takes no payments, locks nothing):
   Price chosen by the owner on Dec 17, 2026: $4.99 a year with a free trial (trial length not set yet).
   The store's own in-app purchase system still has to be added here
   (Apple and Google require their own purchase systems for app features; the web version would need a
   separate checkout). Until then PRO.unlocked is always true, so every tool works for everyone. */
const APP_VERSION = '1.0.0';
const SUPPORT_EMAIL = 'support@example.com'; // PLACEHOLDER: owner to set a real support address before release.
const PRO = {
  unlocked: true, // PLACEHOLDER: always true until the store purchase system is added.
  plan: 'yearly', // planned: $4.99 a year with a free trial. Not live; no price is shown in the app yet.
  price: '$4.99 a year'
};

const CREDITS = [
  ['PDF.js', 'Mozilla', 'Apache-2.0'],
  ['pdf-lib', 'Andrew Dillon', 'MIT'],
  ['pdfmake', 'bpampuch', 'MIT'],
  ['Roboto font (in pdfmake)', 'Google', 'Apache-2.0'],
  ['html-to-pdfmake', 'Aymeric Dominique', 'MIT'],
  ['mammoth', 'Michael Williamson', 'BSD-2-Clause'],
  ['docx', 'Dolan Miu', 'MIT'],
  ['SheetJS Community Edition', 'SheetJS LLC', 'Apache-2.0'],
  ['JSZip', 'Stuart Knightley and others', 'MIT (chosen from MIT or GPLv3)'],
  ['DOMPurify', 'Cure53 and others', 'Apache-2.0 (chosen from MPL-2.0 or Apache-2.0)'],
  ['Tesseract.js and tesseract.js-core', 'Jerome Wu and others', 'Apache-2.0'],
  ['Tesseract English data', 'Google and Tesseract contributors', 'Apache-2.0'],
  ['three.js', 'three.js authors', 'MIT'],
  ['Chakra Petch font', 'Cadson Demak', 'SIL Open Font License 1.1'],
  ['Inter font', 'Rasmus Andersson', 'SIL Open Font License 1.1'],
  ['Capacitor (phone and tablet apps)', 'Ionic', 'MIT'],
  ['Capacitor Printer plugin (phone and tablet apps)', 'Cap-go', 'MPL-2.0']
];

function showAbout() {
  const plat = PLATFORM === 'native' ? 'App' : PLATFORM === 'preview' ? 'Preview' : 'Web';
  const rows = CREDITS.map(c => `<li><b>${esc(c[0])}</b> · ${esc(c[1])} · ${esc(c[2])}</li>`).join('');
  return dialog({
    title: 'About Universal Doc',
    html: `<p class="hint">Version ${esc(APP_VERSION)} (${esc(plat)})</p>
<h3 style="margin:14px 0 6px;font-size:15px">Your privacy</h3>
<p>Universal Doc opens, edits and saves your files on this device. It has no account, no ads and no tracking, and it doesn’t send your files or anything you type to us or anyone else. Reading words from a picture also happens right here.</p>
<p class="hint">It only uses the internet to download its own parts the first time (on the web version) and when you choose to share a file to another app.</p>
<h3 style="margin:14px 0 6px;font-size:15px">Help</h3>
<p>Questions or problems: <a href="mailto:${esc(SUPPORT_EMAIL)}">${esc(SUPPORT_EMAIL)}</a></p>
<details style="margin-top:12px"><summary style="cursor:pointer;font-weight:600">Open-source credits</summary>
<p class="hint">Universal Doc is built with these free libraries and fonts. Thank you to their authors. Full licence texts are in the THIRD_PARTY_NOTICES file that ships with the app.</p>
<ul style="margin:8px 0 0 18px;padding:0;line-height:1.55;font-size:13px">${rows}</ul></details>`,
    acts: [{ label: 'Close', pri: 1, value: true }]
  });
}
{
  const b = $('#aboutBtn');
  if (b) b.onclick = () => showAbout().catch(fail);
}
}
