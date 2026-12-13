/* LWH Offline Receiving 2.0
   Inbound loads for a site with phone data only. Everything is saved on the device first, then synced to Supabase
   (function "offline-receiving") whenever there is signal. Closing a load builds a PDF packet with barcodes and the
   office gets one email per load. */
(function () {
  'use strict';
  const APP_VERSION = '2.3.0';
  const CFG = window.LWH_CONFIG;
  const $ = (id) => document.getElementById(id);

  // ---------- helpers ----------
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));
  const norm = (s) => String(s || '').trim().toUpperCase();
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
  const fmtDate = (iso) => iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const pad = (n) => String(n).padStart(2, '0');
  const todayLot = (d) => { d = d || new Date(); return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '-' + String(d.getFullYear()).slice(2); };
  const isoDay = (d) => { d = d || new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
  const lotToIso = (lot) => { const m = String(lot || '').match(/^(\d{2})-(\d{2})-(\d{2})$/); return m ? '20' + m[3] + '-' + m[1] + '-' + m[2] : ''; };
  const shipperName = (c) => (CFG.shippers.find((s) => s.code === c) || {}).name || c;
  const siteName = (c) => (CFG.consignees.find((s) => s.code === c) || {}).name || c;

  // ---------- VIN ----------
  const vinOk = window.BOLReader.vinOk;

  // ---------- settings ----------
  const SKEY = 'lwhrcv2-settings';
  let settings = {};
  try { settings = JSON.parse(localStorage.getItem(SKEY) || '{}'); } catch (e) { settings = {}; }
  if (!settings.device) settings.device = uid();
  if (settings.autoColor == null) settings.autoColor = true;
  if (settings.site === 'LWHZER') settings.site = 'LWHZE';   // Zero Street code changed (Dec 2026)
  // Sites people can pick: backup sites only when turned on in Settings
  const sites = () => CFG.consignees.filter((c) => !c.backup || settings.showBackup);
  if (!settings.site || !sites().some((c) => c.code === settings.site)) settings.site = sites()[0].code;
  const saveSettings = () => { try { localStorage.setItem(SKEY, JSON.stringify(settings)); } catch (e) { /* full */ } };
  saveSettings();
  const signedIn = () => !!settings.token;
  const userName = () => settings.name || settings.localName || '';

  // Item list and known VINs (from Supabase; kept on the device for offline checks)
  let ITEMS = new Map(), KNOWN = new Map(), APPTS = [], SHIPS = [];
  function loadMaster() {
    try {
      const m = JSON.parse(localStorage.getItem('lwhrcv2-master') || '{}');
      ITEMS = new Map(((m.items && m.items.length ? m.items : window.LWH_ITEMS) || []).map((i) => [i.item, i]));
      KNOWN = new Map((m.vins || []).map((v) => [v.vin, v.where]));
      APPTS = (m.appts || []).filter((a) => a.po).map((a) => Object.assign({}, a, { po: norm(a.po).replace(/\s+/g, '') }));
      SHIPS = m.ships || [];
    } catch (e) { /* none yet */ }
  }
  loadMaster();
  const COLORS = CFG.colors.map(norm);
  function colorOfItem(item) {
    const it = ITEMS.get(item); if (!it) return '';
    const d = norm(it.desc);
    let best = '';
    COLORS.forEach((c) => { if (d.endsWith(c) || d.includes(' ' + c)) { if (c.length > best.length) best = c; } });
    return best;
  }
  function canonColor(v) {
    const s = norm(v).replace(/\s+/g, ' ');
    if (CFG.colorAliases && CFG.colorAliases[s]) return norm(CFG.colorAliases[s]);
    if (COLORS.includes(s)) return s;
    const tight = s.replace(/[^A-Z0-9]/g, '');
    return COLORS.find((c) => c.replace(/[^A-Z0-9]/g, '') === tight) || '';
  }

  // ---------- IndexedDB ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('lwh-receiving', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('receipts')) d.createObjectStore('receipts', { keyPath: 'id' }); // v1, left alone
        if (!d.objectStoreNames.contains('loads')) d.createObjectStore('loads', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(mode, fn) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction('loads', mode);
      const out = fn(t.objectStore('loads'));
      t.oncomplete = () => res(out && out.result !== undefined ? out.result : out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error('Storage aborted'));
    });
  }
  const dbAll = () => tx('readonly', (s) => s.getAll());
  const dbPut = (r) => tx('readwrite', (s) => s.put(r));
  const dbDel = (id) => tx('readwrite', (s) => s.delete(id));

  let loads = [];
  let current = null;

  // Any edit marks the load for the next sync.
  async function persist(L, edited) {
    if (edited !== false) { L.rev = (L.rev || 0) + 1; L.sync = L.sync || {}; L.sync.dirty = true; L.updated_at = new Date().toISOString(); }
    try { await dbPut(L); } catch (e) {
      alert('Could not save on this device (storage may be full). Send or delete older loads. ' + (e && e.message ? e.message : ''));
      throw e;
    }
    updatePills();
    if (edited !== false) kick();
  }

  // ---------- views ----------
  const views = { home: $('viewHome'), form: $('viewForm'), load: $('viewLoad') };
  function show(name) {
    Object.entries(views).forEach(([k, v]) => { v.hidden = k !== name; });
    $('backBtn').hidden = name === 'home';
    window.scrollTo(0, 0);
  }

  // ---------- feedback ----------
  let actx = null;
  function beep(kind) {
    const ok = kind === true || kind === 'ok', warn = kind === 'warn';
    try {
      actx = actx || new (window.AudioContext || window.webkitAudioContext)();
      const o = actx.createOscillator(); const g = actx.createGain();
      o.type = ok ? 'sine' : 'square';
      o.frequency.value = ok ? 1250 : warn ? 660 : 220;
      g.gain.value = 0.12;
      o.connect(g); g.connect(actx.destination);
      o.start(); o.stop(actx.currentTime + (ok ? 0.09 : warn ? 0.2 : 0.35));
    } catch (e) { /* no audio */ }
    if (navigator.vibrate) navigator.vibrate(ok ? 40 : warn ? [60, 40, 60] : [120, 60, 120]);
  }
  function flash(ok) {
    const b = $('guide');
    b.classList.remove('flash-ok', 'flash-err'); void b.offsetWidth;
    b.classList.add(ok ? 'flash-ok' : 'flash-err');
  }
  function scanMsg(html, kind) {
    const m = $('scanMsg');
    m.innerHTML = html;
    m.className = 'scan-msg' + (kind ? ' ' + kind : '');
  }

  // ---------- network / API ----------
  async function api(action, body, timeoutMs) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs || 45000);
    try {
      const res = await fetch(CFG.api, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctl.signal, cache: 'no-store',
        body: JSON.stringify(Object.assign({ action, token: settings.token || '' }, body || {}))
      });
      let j; try { j = await res.json(); } catch (e) { throw Object.assign(new Error('Server sent back something unexpected (' + res.status + ').'), { network: true }); }
      if (j && j.error === 'signed_out' && action !== 'login') {
        settings.token = ''; saveSettings(); renderWho();
      }
      return j;
    } catch (e) {
      if (e.network) throw e;
      throw Object.assign(new Error(e.name === 'AbortError' ? 'No answer from the server (weak signal).' : 'No connection.'), { network: true });
    } finally { clearTimeout(t); }
  }

  // ---------- sign in ----------
  function renderWho() {
    $('signCard').hidden = signedIn() || !!settings.offlineOk;
    $('whoBar').hidden = !signedIn() && !settings.offlineOk;
    $('whoName').textContent = signedIn() ? 'Signed in: ' + settings.name : (userName() || 'Not signed in') + ' (not signed in: loads wait on this device until someone signs in)';
    $('whoSite').textContent = '| ' + siteName(settings.site);
    $('signOutBtn').hidden = !signedIn();
    if (!signedIn() && settings.offlineOk) $('signCard').hidden = !navigator.onLine;
  }
  async function signIn() {
    const id = $('siId').value.trim(), pin = $('siPin').value.trim();
    if (!/^\d{1,6}$/.test(id)) { $('siMsg').textContent = 'Enter your employee ID.'; return; }
    if (!pin) { $('siMsg').textContent = 'Enter your PIN.'; return; }
    $('siMsg').textContent = 'Signing in...';
    try {
      const r = await api('login', { emp_id: id, pin });
      if (!r.ok) { $('siMsg').textContent = r.message || 'Not recognized.'; beep(false); return; }
      settings.token = r.token; settings.emp_id = r.emp_id; settings.name = r.name; settings.offlineOk = false; saveSettings();
      $('siPin').value = ''; $('siMsg').textContent = '';
      beep(true);
      renderWho();
      await refreshMaster();
      kick(0);
    } catch (e) { $('siMsg').textContent = e.message + ' Sign in once you have signal, or start without signing in.'; }
  }
  async function guestSignIn() {
    const name = $('gName').value.trim().replace(/\s+/g, ' '), code = $('gCode').value.trim();
    if (name.length < 2 || !name.includes(' ')) { $('gMsg').textContent = 'Enter your first and last name.'; return; }
    if (!code) { $('gMsg').textContent = 'Enter the crew code.'; return; }
    $('gMsg').textContent = 'Signing in...';
    try {
      const r = await api('guest_login', { name, code });
      if (!r.ok) { $('gMsg').textContent = r.message || 'Not recognized.'; beep(false); return; }
      settings.token = r.token; settings.emp_id = null; settings.name = r.name; settings.offlineOk = false; saveSettings();
      $('gCode').value = ''; $('gMsg').textContent = '';
      beep(true);
      renderWho();
      await refreshMaster();
      kick(0);
    } catch (e) { $('gMsg').textContent = e.message + ' Sign in once you have signal, or start without signing in.'; }
  }
  async function refreshMaster() {
    if (!signedIn() || !navigator.onLine) return;
    try {
      const r = await api('setup', {});
      if (r && r.ok) {
        localStorage.setItem('lwhrcv2-master', JSON.stringify({ items: r.items || [], vins: r.vins || [], appts: r.appts || [], ships: r.ships || [], at: new Date().toISOString(), email_to: r.email_to || '' }));
        if (r.name) { settings.name = r.name; saveSettings(); }
        loadMaster();
      }
    } catch (e) { /* offline: keep the cached list */ }
  }

  // ---------- HOME ----------
  function loadState(L) {
    const s = L.sync || {};
    const pending = L.photos.filter((p) => !p.up).length;
    if (L.status === 'closed' && s.emailed) return { cls: 'sent', text: 'Emailed' };
    if (s.error) return { cls: 'failed', text: 'Problem' };
    if (L.status === 'closed') return { cls: 'queued', text: signedIn() ? 'Sending' : 'Waiting to send' };
    if (!s.synced || s.dirty || pending) return { cls: 'open', text: 'Open (not synced)' };
    return { cls: 'open', text: 'Open' };
  }
  function renderHome() {
    current = null; if (guideOn) closeGuide();
    show('home');
    renderWho();
    $('sName').value = settings.localName || '';
    $('siteField').hidden = sites().length < 2;
    $('sShowBackup').checked = !!settings.showBackup;
    $('sSite').innerHTML = sites().map((c) => '<option value="' + c.code + '"' + (c.code === settings.site ? ' selected' : '') + '>' + esc(c.name + ' (' + c.code + ')') + '</option>').join('');
    $('sAutoColor').checked = !!settings.autoColor;
    $('sAskQty').checked = !!settings.askQty;
    const list = $('loadList');
    const sorted = loads.slice().sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''));
    list.innerHTML = sorted.length ? sorted.map((L) => {
      const st = loadState(L);
      const qty = L.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
      return '<button class="load-item ' + (st.cls === 'sent' ? 'sent' : '') + '" data-id="' + esc(L.id) + '">' +
        '<div><div class="li-title">' + esc(L.po || L.bol_no || 'No PO yet') + '<span class="li-status ' + st.cls + '">' + esc(st.text) + '</span></div>' +
        '<div class="li-sub">' + esc(L.shipper) + ' &rarr; ' + esc(L.consignee) + ' | Lot ' + esc(L.lot) + ' | ' + esc(fmtDate(L.created_at)) +
        (L.sync && L.sync.office_ref ? ' | ' + esc(L.sync.office_ref) : '') + '</div></div>' +
        '<div class="li-count"><strong>' + qty + (L.expected_pcs ? '/' + esc(L.expected_pcs) : '') + '</strong>units</div></button>';
    }).join('') : '<div class="empty">No loads yet. Tap <strong>New load</strong> when a trailer is at the door.</div>';
    storageInfo();
    ocrInfo();
    syncLine();
  }
  async function storageInfo() {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        $('storageInfo').textContent = 'Device storage used: ' + (e.usage / 1048576).toFixed(1) + ' MB';
      }
    } catch (e) { /* ignore */ }
  }
  function syncLine() {
    const m = JSON.parse(localStorage.getItem('lwhrcv2-master') || '{}');
    $('syncLine').textContent = (m.items ? m.items.length + ' items on the CFMOTO list' : ITEMS.size + ' items (built-in list)') +
      (m.email_to ? ' | emails go to ' + m.email_to : '') + (settings.lastSync ? ' | last sync ' + fmtTime(settings.lastSync) : '');
  }

  // ---------- photos ----------
  function compress(file) {
    return new Promise((res, rej) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        const max = CFG.photo.maxSide;
        let w = img.naturalWidth, h = img.naturalHeight;
        const s = Math.min(1, max / Math.max(w, h));
        w = Math.round(w * s); h = Math.round(h * s);
        const c = document.createElement('canvas'); c.width = w; c.height = h;
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); g.drawImage(img, 0, 0, w, h);
        res({ dataUrl: c.toDataURL('image/jpeg', CFG.photo.quality), w, h, srcUrl: url });
      };
      img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('Could not read that photo.')); };
      img.src = url;
    });
  }

  // ---------- LOAD HEADER FORM ----------
  const HEAD = [['fShipper', 'shipper'], ['fConsignee', 'consignee'], ['fPo', 'po'], ['fOrder', 'order_no'], ['fBol', 'bol_no'],
    ['fBillTo', 'bill_to'], ['fLot', 'lot'], ['fExpected', 'expected_pcs'], ['fCarrier', 'carrier'], ['fTrailer', 'trailer'],
    ['fSeal', 'seal'], ['fArc', 'arcbest_ref'], ['fNotes', 'notes']];
  const OCR_MAP = { shipper: 'fShipper', po: 'fPo', order_no: 'fOrder', bol_no: 'fBol', expected_pcs: 'fExpected', carrier: 'fCarrier', trailer: 'fTrailer', seal: 'fSeal', arcbest_ref: 'fArc' };
  const LABELS = { shipper: 'Shipper', po: 'PO', order_no: 'Order no', bol_no: 'BOL number', expected_pcs: 'Pcs on BOL', trailer: 'Trailer', seal: 'Seal', arcbest_ref: 'ArcBest ref' };
  let draft = null;      // load being created from the form
  let editing = false;
  let ocrRun = 0;

  function fillSelects() {
    $('fShipper').innerHTML = '<option value="">Pick shipper</option>' + CFG.shippers.map((s) => '<option value="' + s.code + '">' + esc(s.code + ' - ' + s.name) + '</option>').join('');
    const list = sites().slice();
    if (draft && draft.consignee && !list.some((c) => c.code === draft.consignee)) list.push(CFG.consignees.find((c) => c.code === draft.consignee) || { code: draft.consignee, name: draft.consignee });
    $('fConsigneeField').hidden = list.length < 2;
    $('fConsignee').innerHTML = list.map((s) => '<option value="' + s.code + '">' + esc(s.code + ' - ' + s.name) + '</option>').join('');
  }
  function openForm(L, isEdit) {
    editing = !!isEdit;
    draft = L;
    fillSelects();
    $('formTitle').textContent = isEdit ? 'Edit load info' : 'New load: check the BOL info';
    $('formMsg').textContent = '';
    HEAD.forEach(([id, k]) => { const el = $(id); el.value = L[k] == null ? '' : L[k]; el.classList.remove('ocr-filled', 'ocr-conflict'); });
    $('formSave').textContent = isEdit ? 'Save' : 'Looks right: start scanning';
    $('ocrBox').hidden = true;
    renderBolExtra();
    fillAppts();
    apptCheck();
    show('form');
  }
  function renderBolExtra() {
    const L = draft; const bits = [];
    if (L.bol_desc) bits.push('BOL shows: <strong>' + esc(L.bol_desc) + '</strong>');
    if (L.trailer_box) bits.push('Laredo cross-dock container (ArcBest tracking only): ' + esc(L.trailer_box) + '. The trailer field uses the delivery trailer from the top line.');
    if (L.bol_items && L.bol_items.length) bits.push('Item' + (L.bol_items.length > 1 ? 's' : '') + ' on BOL: <strong>' + L.bol_items.map(esc).join(', ') + '</strong>');
    if (L.bol_vins && L.bol_vins.length) bits.push(L.bol_vins.length + ' VIN' + (L.bol_vins.length > 1 ? 's' : '') + ' listed on the BOL. Scans are checked against them.');
    $('bolExtra').innerHTML = bits.join('<br>');
  }
  function newLoad() {
    const now = new Date();
    return {
      id: uid(), status: 'open', shipper: '', consignee: settings.site, bill_to: CFG.billTo, po: '', order_no: '', bol_no: '',
      arcbest_ref: '', carrier: '', trailer: '', seal: '', expected_pcs: '', lot: todayLot(now), arrived_on: isoDay(now), notes: '',
      bol_vins: [], bol_items: [], bol_desc: '', lines: [], photos: [], rev: 0, sync: { dirty: true },
      created_at: now.toISOString(), started_by: userName(), started_by_emp: settings.emp_id || null
    };
  }
  async function newFromPhoto(input) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file) return;
    const L = newLoad();
    let ph;
    try { ph = await compress(file); } catch (e) { alert(e.message); return; }
    L.photos.push({ id: uid(), kind: 'BOL', dataUrl: ph.dataUrl, w: ph.w, h: ph.h, taken_at: new Date().toISOString(), up: false });
    openForm(L, false);
    runOcr(L, ph.srcUrl);
  }
  async function runOcr(L, src) {
    const run = ++ocrRun;
    $('ocrBox').hidden = false;
    $('ocrImg').src = L.photos[0].dataUrl;
    const step = (t, p) => { if (run !== ocrRun) return; $('ocrStatus').textContent = t; $('ocrBar').style.width = p + '%'; };
    $('ocrNote').textContent = 'You can start filling in fields while it reads.';
    const alive = () => run === ocrRun && draft === L && !views.form.hidden;
    const fill = (r) => {
      let n = 0;
      Object.entries(OCR_MAP).forEach(([k, id]) => {
        const el = $(id);
        if (r.fields[k] && (!el.value.trim() || el.classList.contains('ocr-filled'))) {
          if (el.value !== r.fields[k]) n++;
          el.value = r.fields[k]; el.classList.add('ocr-filled');
        }
      });
      if (r.vins && r.vins.length) L.bol_vins = r.vins;
      if (r.items && r.items.length) L.bol_items = r.items;
      if (r.fields.description) L.bol_desc = r.fields.description;
      if (r.fields.ship_ref) L.ship_ref = r.fields.ship_ref;
      if (r.fields.trailer_box) L.trailer_box = r.fields.trailer_box;
      renderBolExtra();
      apptCheck();
      return n;
    };
    try {
      const r = await window.BOLReader.read(src, {
        items: [...ITEMS.keys()], onStep: step,
        onFirst: (f) => { if (!alive()) return; fill(f); $('ocrNote').textContent = 'First read is filled in (yellow). Double-checking now...'; }
      });
      URL.revokeObjectURL(src);
      if (!alive()) return;
      $('ocrBar').style.width = '100%';
      fill(r);
      const n = Object.keys(OCR_MAP).filter((k) => $(OCR_MAP[k]).classList.contains('ocr-filled')).length;
      const conf = Object.entries(r.conflicts || {}).filter(([k]) => OCR_MAP[k]);
      conf.forEach(([k]) => $(OCR_MAP[k]).classList.add('ocr-conflict'));
      $('ocrStatus').textContent = n ? 'Filled ' + n + ' field' + (n > 1 ? 's' : '') + ' from the photo' : 'Could not read the BOL. Type the fields in.';
      $('ocrNote').innerHTML = (conf.length ? '<span class="conflict-note"><strong>Check against the paper</strong> (the two reads disagree): ' +
        conf.map(([k, v]) => '<br>' + esc(LABELS[k] || k) + ': ' + esc(v[0]) + ' or ' + esc(v[1])).join('') + '</span><br>' : '') +
        (n ? 'Yellow fields came from the photo. <strong>Check the PO and BOL number against the paper</strong>, then tap the button.' : 'Try a flatter, closer photo with no glare, or type it in.');
      beep(conf.length ? 'warn' : n ? true : 'warn');
    } catch (e) {
      if (run !== ocrRun) return;
      $('ocrStatus').textContent = 'Text reader not available: ' + (e.message || e) + ' Type the fields in.';
      $('ocrBar').style.width = '0%';
    }
  }
  // ---------- PO check against dock appointments + ArcBest shipment list ----------
  const fmtAppt = (a) => fmtDate(a.at) + (a.carrier ? ', ' + a.carrier : '') + (a.trailer ? ', trailer ' + a.trailer : '') + (a.status === 'DONE' ? ' (done)' : '');
  function fillAppts() {
    const now = Date.now();
    const near = APPTS.filter((a) => Math.abs(Date.parse(a.at) - now) < 36 * 3600000).sort((a, b) => a.at.localeCompare(b.at));
    $('apptField').hidden = !near.length;
    $('fAppt').innerHTML = '<option value="">Pick an appointment (' + near.length + ' today and around today)</option>' +
      near.map((a, i) => '<option value="' + i + '">' + esc(fmtTime(a.at) + '  ' + a.po + '  ' + (a.carrier || '') + (a.trailer ? '  #' + a.trailer : '')) + '</option>').join('');
    fillAppts.near = near;
  }
  function useAppt(a) {
    const setIf = (id, v) => { const el = $(id); if (v && (!el.value.trim() || el.classList.contains('ocr-filled') || el.classList.contains('ocr-conflict') || id === 'fPo')) { el.value = v; el.classList.remove('ocr-filled', 'ocr-conflict'); } };
    setIf('fPo', a.po); setIf('fCarrier', a.carrier); setIf('fTrailer', a.trailer); setIf('fSeal', a.seal);
    apptCheck();
  }
  function apptCheck() {
    const box = $('apptCheck');
    const po = norm($('fPo').value).replace(/\s+/g, '');
    const bits = [];
    let cls = '';
    if (po && APPTS.length) {
      const exact = APPTS.filter((a) => a.po === po);
      if (exact.length) { cls = 'ok'; bits.push('\u2713 PO matches a dock appointment: ' + esc(fmtAppt(exact[0]))); }
      else {
        const base = po.replace(/-\d{1,3}$/, '');
        const cands = APPTS.map((a) => ({ a, d: window.BOLReader.lev(po, a.po) })).filter((x) => x.d <= 2 || x.a.po === base || x.a.po.replace(/-\d{1,3}$/, '') === po)
          .sort((x, y) => x.d - y.d || Math.abs(Date.parse(x.a.at) - Date.now()) - Math.abs(Date.parse(y.a.at) - Date.now())).slice(0, 3);
        cls = 'warn';
        bits.push('PO ' + esc(po) + ' is not on a dock appointment from the last few days.' + (cands.length ? ' Did the photo misread it?' : ' Check it against the paper.'));
        cands.forEach((x, i) => bits.push('<button type="button" class="btn btn-small" data-appt="' + i + '">Use ' + esc(x.a.po) + '</button> ' + esc(fmtAppt(x.a))));
        apptCheck.cands = cands.map((x) => x.a);
      }
    }
    const bol = norm($('fBol').value), ref = draft && draft.ship_ref;
    const sh = SHIPS.find((x) => x.ref && (norm(x.ref) === bol || (bol && bol.startsWith(norm(x.ref))) || (ref && norm(x.ref) === ref)));
    if (sh) {
      bits.push('ArcBest shipment list: ' + esc(sh.ref) + ' from ' + esc(sh.origin || '?') + ', ' + esc(sh.model || '') + ' x ' + esc(sh.qty || '?') + (sh.date ? ' (ship date ' + esc(sh.date) + ')' : ''));
      if (sh.qty && !$('fExpected').value.trim()) { $('fExpected').value = sh.qty; $('fExpected').classList.add('ocr-filled'); }
    }
    box.hidden = !bits.length;
    box.className = 'appt-check ' + cls;
    box.innerHTML = bits.join('<br>');
  }

  async function submitForm(ev) {
    ev.preventDefault();
    const v = {};
    HEAD.forEach(([id, k]) => { v[k] = $(id).value.trim(); });
    ['po', 'order_no', 'bol_no', 'bill_to', 'trailer', 'seal'].forEach((k) => { v[k] = v[k].toUpperCase().replace(/\s+/g, ''); });
    const msg = (t, id) => { $('formMsg').textContent = t; if (id) $(id).focus(); };
    if (!v.shipper) return msg('Pick the shipper.', 'fShipper');
    if (!v.consignee) return msg('Pick the consignee.', 'fConsignee');
    if (!v.po) return msg('Enter the PO (Bill-To Ref) from the BOL.', 'fPo');
    if (!/^\d{2}-\d{2}-\d{2}$/.test(v.lot)) return msg('Lot should look like ' + todayLot() + '.', 'fLot');
    if (v.expected_pcs && !/^\d{1,4}$/.test(v.expected_pcs)) return msg('Pcs on BOL must be a whole number.', 'fExpected');
    if (!/^CFM-\d{2}CFTTN-\d{6}-\d{1,3}$/.test(v.po) && !confirm('PO ' + v.po + ' does not look like CFM-26CFTTN-000000-0. Use it anyway?')) return;
    const dup = loads.find((x) => x.id !== draft.id && norm(x.po) === v.po && (norm(x.bol_no) === v.bol_no || !v.bol_no));
    if (dup && !confirm('PO ' + v.po + ' is already on this device (' + fmtDate(dup.created_at) + '). Start another load for it anyway?')) return;
    const L = draft;
    const lotChanged = editing && L.lot !== v.lot;
    Object.assign(L, v);
    L.arrived_on = lotToIso(L.lot) || L.arrived_on;
    if (lotChanged && L.lines.length && confirm('Change the lot on all ' + L.lines.length + ' units to ' + L.lot + '?')) L.lines.forEach((l) => { l.lot = L.lot; });
    const isNew = !editing;
    if (isNew) loads.push(L);
    ocrRun++;
    await persist(L);
    openLoad(L);
    if (isNew) openGuide();   // straight from the BOL into scanning
  }

  // ---------- LOAD VIEW ----------
  const locked = () => current && current.status === 'closed';
  let cur = null;           // unit being built
  let lastUnitId = null, lastUnitAt = 0;

  function emptyCur() { return { item: '', item_desc: '', vin: '', color: '', colorSrc: '', qty: 1, qtySet: false }; }
  function openLoad(L) {
    current = L; cur = emptyCur();
    show('load');
    renderLoad();
    scanMsg('Ready. Scan the item (PRODUCT NO) or the VIN.', '');

  }
  function renderLoad() {
    const L = current;
    $('hRoute').textContent = L.shipper + ' → ' + L.consignee;
    $('hPo').textContent = L.po || '-';
    $('hBol').textContent = L.bol_no || '-';
    $('hLot').textContent = L.lot;
    const qty = L.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    $('sPhotos').textContent = '(' + L.photos.length + ')';
    const lk = locked();
    document.querySelectorAll('#steps [data-open]').forEach((b) => { b.hidden = lk; });
    $('closedBanner').hidden = !lk;
    $('closedBanner').textContent = lk ? 'Closed ' + fmtDate(L.closed_at) + ' by ' + (L.closed_by || '') + '. Read-only.' : '';
    $('minPh').textContent = CFG.minLoadPhotos;
    renderSlots(); renderUnits(); renderBolCheck(); renderPhotos(); renderSend(); renderSyncBanner(); renderSteps();
  }
  function renderSyncBanner() {
    const L = current, s = L.sync || {};
    const pend = L.photos.filter((p) => !p.up).length;
    let t, cls = '';
    if (s.error) { t = 'Not synced: ' + s.error; cls = 'bad'; }
    else if (!signedIn()) { t = 'Saved on this device. It syncs after someone signs in on the home screen.'; cls = 'warn'; }
    else if (!navigator.onLine) { t = 'No signal. Saved on this device; it syncs when signal comes back.'; cls = 'warn'; }
    else if (s.dirty || !s.synced || pend) { t = 'Saved on this device. Syncing' + (pend ? ' (' + pend + ' photo' + (pend > 1 ? 's' : '') + ' to upload)' : '') + '...'; }
    else { t = 'Synced to Supabase ' + fmtTime(s.at) + '.'; cls = 'ok'; }
    const w = (s.warnings || []);
    $('syncBanner').className = 'sync-line ' + cls;
    $('syncBanner').innerHTML = esc(t) + (w.length ? '<div class="warn-list">' + w.map((x) => '<div>' + esc(warnText(x)) + '</div>').join('') + '</div>' : '');
  }
  function warnText(w) {
    if (w.kind === 'other_load') return 'VIN ' + w.vin + ' is also on load ' + w.ref + (w.site ? ' at ' + w.site : '') + (w.at ? ' (' + w.at + ')' : '') + '.';
    if (w.kind === 'in_wms') return 'VIN ' + w.vin + ' is already in BirdsEye inventory (' + w.ref + ', lot ' + w.site + ').';
    return String(w.vin || '') + ' ' + String(w.kind || '');
  }

  // ---------- the 5 steps on the load screen ----------
  function renderSteps() {
    const L = current, lk = locked();
    const qty = L.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const bol = L.photos.filter((p) => p.kind === 'BOL').length;
    const lp = L.photos.filter((p) => p.kind === 'Load').length;
    const dmg = L.photos.filter((p) => p.kind === 'Damage').length;
    const set = (n, done, text, warn) => {
      const el = $('st' + n);
      el.classList.toggle('done', !!done);
      el.classList.toggle('warn', !!warn);
      $('st' + n + 's').textContent = text;
    };
    set(1, bol > 0, bol ? bol + ' page' + (bol > 1 ? 's' : '') : 'No BOL photo yet');
    set(2, !!L.po, (L.po || 'No PO') + (L.expected_pcs ? ' | ' + L.expected_pcs + ' pcs on BOL' : ''));
    const exp = L.expected_pcs ? +L.expected_pcs : 0;
    set(3, exp ? qty === exp : qty > 0, qty + (exp ? ' of ' + exp : '') + ' unit' + (qty === 1 && !exp ? '' : 's') + ' scanned', exp && qty > exp);
    set(4, lp >= CFG.minLoadPhotos, lp + ' of ' + CFG.minLoadPhotos + ' load photos' + (dmg ? ' | ' + dmg + ' damage' : ''));
    const s = L.sync || {};
    set(5, lk && s.emailed, lk ? (s.emailed ? 'Emailed ' + fmtTime(s.emailed_at) : 'Closed, sending...') : 'When everything above is done');
    $('scanStartBtn').textContent = qty ? 'Keep scanning' : 'Scan units';
  }

  // ---------- guided scanner (full screen, one step at a time) ----------
  const STEP_TEXT = {
    item: ['Scan the ITEM', 'PRODUCT NO barcode on the unit label (starts with U27 or Z27). Pointing at the whole label can catch the VIN too.'],
    vin: ['Scan the VIN', 'VIN barcode on the unit label (starts with LCE).'],
    color: ['Scan the COLOR', 'From the color barcode sheet. It must match this item.'],
    qty: ['Scan the QTY', 'Qty barcode (how many in this package).']
  };
  let guideOn = false, camOn = false, camWanted = true;
  const seen = new Map();   // barcode -> last time the camera saw it (so a barcode still in view is not taken twice)
  function renderGuide() {
    if (!guideOn) return;
    const m = missing();
    const step = !cur.item ? 'item' : m.includes('VIN') ? 'vin' : m.includes('color') ? 'color' : m.includes('qty') ? 'qty' : 'item';
    const [t, h] = STEP_TEXT[step];
    $('gPrompt').textContent = t;
    $('gHelp').textContent = h;
    const showQty = cur.item && needQty(cur.item);
    document.querySelectorAll('#gSteps span').forEach((sp) => {
      const k = sp.dataset.s;
      if (k === 'qty') sp.hidden = !showQty;
      const done = k === 'item' ? !!cur.item : k === 'vin' ? !!cur.vin : k === 'color' ? !!cur.color && cur.colorSrc === 'scan' : cur.qtySet;
      sp.classList.toggle('done', done);
      sp.classList.toggle('now', k === step);
    });
    const qty = current.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    $('gCount').textContent = qty;
    $('gExp').textContent = current.expected_pcs ? ' of ' + current.expected_pcs + ' units' : ' units';
  }
  async function openGuide() {
    if (!current || locked()) return;
    guideOn = true; seen.clear();
    $('guide').hidden = false;
    document.body.classList.add('no-scroll');
    renderSlots(); renderGuide();
    scanMsg(current.lines.length ? 'Ready for the next unit.' : 'Ready. Point the camera at the unit label.', '');
    if (camWanted) await startCam(); else bluetoothMode();
  }
  async function closeGuide() {
    if (camOn) { window.LWHScanner.stop(); camOn = false; }
    guideOn = false;
    $('guide').hidden = true;
    document.body.classList.remove('no-scroll');
    if (current && !views.load.hidden) renderLoad();
  }
  async function startCam() {
    $('camReader').hidden = false;
    $('gCamToggle').textContent = 'Camera off (Bluetooth scanner)';
    try {
      await window.LWHScanner.start($('camReader'), onFrame, { multi: true });
      camOn = true;
    } catch (e) {
      camOn = false;
      scanMsg('Camera did not start: ' + esc(e && e.name === 'NotAllowedError' ? 'allow camera access for this site in the browser settings.' : (e.message || e)) + ' You can still use a Bluetooth scanner or type it.', 'err');
    }
  }
  function bluetoothMode() {
    if (camOn) { window.LWHScanner.stop(); camOn = false; }
    $('camReader').hidden = true;
    $('gCamToggle').textContent = 'Use the camera';
    setTimeout(() => $('scanIn').focus(), 50);
  }
  // Everything the camera read in one frame. Several barcodes at once (item + VIN off the label) are taken in order.
  const ORDER = { item: 0, vin: 1, color: 2, qty: 3, badvin: 4, vehicle: 5, unknown: 6 };
  function onFrame(texts) {
    const now = Date.now();
    const fresh = [];
    texts.forEach((t) => {
      const last = seen.get(t);
      seen.set(t, now);
      if (!last || now - last > 1500) fresh.push(t);
    });
    if (!fresh.length || pending) return;
    let list = fresh.map((t) => ({ t, c: classify(t) }));
    // The label's vehicle code is noise when the item or VIN is in the same picture
    if (list.length > 1) list = list.filter((x) => x.c.kind !== 'vehicle' && x.c.kind !== 'unknown');
    list.sort((a, b) => ORDER[a.c.kind] - ORDER[b.c.kind]);
    list.forEach((x) => handleScan(x.t));
  }

  // ---------- scanning ----------
  // Units are always 1. Ask for qty only for things that are not units (accessories later) or when the setting is on.
  const needQty = (item) => !!settings.askQty || !!(item && !ITEMS.has(item) && !CFG.itemPattern.test(item));
  const isUnitItem = (item) => ITEMS.has(item) || CFG.itemPattern.test(item);
  function renderSlots() {
    const c = cur || emptyCur();
    const set = (id, v, ph) => { const el = $(id); el.textContent = v || ph; el.parentElement.classList.toggle('filled', !!v); };
    set('slItem', c.item, 'scan');
    $('slItemSub').textContent = c.item ? (ITEMS.get(c.item) ? ITEMS.get(c.item).group : 'not on item list') : '';
    $('slLot').textContent = current ? current.lot : '';
    $('slLot').parentElement.classList.add('filled');
    set('slVin', c.vin, 'scan');
    $('slVinSub').textContent = c.vin && current.bol_vins.length ? (current.bol_vins.includes(c.vin) ? 'on BOL' : 'NOT on BOL list') : '';
    set('slColor', c.colorSrc === 'scan' ? c.color : '', 'scan');
    $('slColorSub').textContent = c.colorSrc === 'scan' ? 'scanned' : c.color ? 'expect ' + c.color : '';
    const q = c.qtySet || !needQty(c.item) ? String(c.qty) : '';
    set('slQty', q, needQty(c.item) ? 'scan' : '1');
    $('slQtySub').textContent = c.item && needQty(c.item) && !c.qtySet ? 'scan qty' : '';
    renderGuide();
  }
  function classify(raw) {
    const spaced = String(raw || '').replace(/[\r\n\t]/g, '').trim().toUpperCase().replace(/\s+/g, ' ');
    let v = spaced.replace(/\s+/g, '');
    if (!v) return { kind: 'empty' };
    if (v.length === 18 && v[0] === 'I' && /^[A-HJ-NPR-Z0-9]{17}$/.test(v.slice(1))) v = v.slice(1);
    if (/^[A-HJ-NPR-Z0-9]{17}$/.test(v)) {
      if (!CFG.vinCheckDigit || vinOk(v)) return { kind: 'vin', v };
      if (!ITEMS.has(v)) return { kind: 'badvin', v };
    }
    if (/^MP\d{8,}$/.test(v)) return { kind: 'vehicle', v };
    if (ITEMS.has(v)) return { kind: 'item', v };
    const col = canonColor(spaced);
    if (col) return { kind: 'color', v: col };
    if (/^\d{1,3}$/.test(v) && +v > 0) return { kind: 'qty', v: +v };
    if (CFG.itemPattern.test(v)) return { kind: 'item', v, unlisted: true };
    if (v.length === 17) return { kind: 'badvin', v };
    return { kind: 'unknown', v: spaced };
  }
  let pending = null;   // a scan waiting for a person to decide (override or where it goes)
  function ask(html, buttons, onPick) {
    pending = onPick;
    $('pickBox').innerHTML = '<span>' + html + '</span>' + buttons.map((b) => '<button class="btn btn-small' + (b.primary ? ' btn-primary' : '') + '" data-pick="' + esc(b.v) + '">' + esc(b.t) + '</button>').join('');
    $('pickBox').hidden = false;
  }
  function clearAsk() { pending = null; $('pickBox').hidden = true; $('pickBox').innerHTML = ''; }
  function bad(msg) { scanMsg(msg, 'err'); beep(false); flash(false); }

  function handleScan(raw) {
    if (!current || locked()) return;
    clearAsk();
    const c = classify(raw);
    if (c.kind === 'empty') { if (canSave()) saveUnit(); return; }
    if (c.kind === 'vehicle') return bad('That is the <strong>Vehicle code</strong> barcode. Scan <strong>PRODUCT NO</strong> for the item, or the <strong>VIN</strong>.');
    if (c.kind === 'badvin') return bad('<strong>' + esc(c.v) + '</strong> looks like a VIN but fails the check digit: one character is misread. Rescan the VIN barcode.');
    if (c.kind === 'unknown') {
      bad('Not sure what <strong>' + esc(c.v) + '</strong> is.');
      ask('Where does <strong>' + esc(c.v) + '</strong> go?', [{ t: 'Item', v: 'item' }, { t: 'Color', v: 'color' }, { t: 'Qty', v: 'qty' }, { t: 'Ignore', v: '' }], (k) => {
        if (k === 'item') applyItem(norm(c.v).replace(/\s+/g, ''), true);
        else if (k === 'color') { const col = norm(c.v); if (!COLORS.includes(col)) COLORS.push(col); applyColor(col); }
        else if (k === 'qty') { const n = parseInt(c.v, 10); if (n > 0 && n < 1000) applyQty(n); else bad('Qty must be a number.'); }
      });
      return;
    }
    if (c.kind === 'item') return applyItem(c.v, c.unlisted);
    if (c.kind === 'vin') return applyVin(c.v);
    if (c.kind === 'color') return applyColor(c.v);
    if (c.kind === 'qty') return applyQty(c.v);
  }
  const recentLast = () => lastUnitId && Date.now() - lastUnitAt < 3 * 60000 && current.lines.find((l) => l.id === lastUnitId);
  const curEmpty = () => !cur.item && !cur.vin && !(cur.colorSrc === 'scan');

  function applyItem(item, unlisted) {
    const just = lastUnitId && current.lines.find((l) => l.id === lastUnitId);
    if (curEmpty() && just && just.item === item && Date.now() - lastUnitAt < 2500 && guideOn && camOn) return;
    const before = cur.item;
    cur.item = item;
    cur.item_desc = ITEMS.get(item) ? ITEMS.get(item).desc : '';
    const expColor = colorOfItem(item);
    if (cur.colorSrc === 'scan' && expColor && cur.color !== expColor) {
      const scanned = cur.color; cur.color = expColor; cur.colorSrc = 'item';
      renderSlots();
      return bad('Item ' + esc(item) + ' is <strong>' + esc(expColor) + '</strong> but <strong>' + esc(scanned) + '</strong> was scanned. Color set to ' + esc(expColor) + '; rescan if the label differs.');
    }
    if (cur.colorSrc !== 'scan') { cur.color = settings.autoColor ? expColor : ''; cur.colorSrc = cur.color ? 'item' : ''; }
    let note = '';
    if (unlisted) note = ' <strong>Not on the CFMOTO item list</strong>: check the number.';
    if (current.bol_items.length && !current.bol_items.includes(item)) note += ' Not the item on the BOL (' + esc(current.bol_items.join(', ')) + ').';
    renderSlots();
    if (trySave()) return;
    scanMsg((before && before !== item ? 'Item changed to ' : 'Item ') + '<strong>' + esc(item) + '</strong>' + (cur.item_desc ? ' (' + esc(cur.item_desc) + ')' : '') + '.' + note + ' ' + nextHint(), note ? 'err' : '');
    beep(note ? 'warn' : true); if (!note) flash(true);
  }
  function vinProblem(vin) {
    const here = current.lines.find((l) => l.vin === vin);
    if (here) return { block: true, msg: 'Duplicate: VIN ' + vin + ' is already unit #' + here.n + ' on this load.' };
    for (const L of loads) {
      if (L.id === current.id) continue;
      const u = L.lines.find((l) => l.vin === vin);
      if (u) return { msg: 'VIN ' + vin + ' was already received on PO ' + (L.po || L.bol_no) + ' (' + fmtDate(u.scanned_at) + ').' };
    }
    if (KNOWN.has(vin)) {
      const [where, loadId] = String(KNOWN.get(vin)).split('|');
      if (loadId !== current.id && !loads.some((L) => L.id === loadId)) return { msg: 'VIN ' + vin + ' is already ' + where + '.' };
    }
    return null;
  }
  function applyVin(vin, force) {
    const just = lastUnitId && current.lines.find((l) => l.id === lastUnitId);
    if (!cur.vin && !cur.item && just && just.vin === vin && Date.now() - lastUnitAt < 20000) return;   // the label just scanned is still in view
    if (!force) {
      const p = vinProblem(vin);
      if (p && p.block) return bad(esc(p.msg));
      if (p) {
        bad(esc(p.msg));
        ask('Receive it on this load anyway?', [{ t: 'Receive anyway', v: 'y', primary: true }, { t: 'No', v: '' }], (k) => { if (k) applyVin(vin, true); });
        return;
      }
    }
    if (cur.vin && cur.vin !== vin && cur.item) {
      // A second VIN before the unit saved: the first unit is missing something
      return bad('This unit already has VIN ' + esc(cur.vin) + '. ' + nextHint() + ' Or tap Start this unit over.');
    }
    cur.vin = vin;
    let note = '';
    if (current.bol_vins.length && !current.bol_vins.includes(vin)) note = ' <strong>Not on the BOL VIN list.</strong> Check the BOL.';
    renderSlots();
    if (trySave(note)) return;
    scanMsg('VIN <strong>' + esc(vin) + '</strong>.' + note + ' ' + nextHint(), note ? 'err' : '');
    beep(note ? 'warn' : true); if (!note) flash(true);
  }
  function applyColor(col) {
    const last = recentLast();
    if (curEmpty() && last) {
      if (last.color === col) { scanMsg('Color <strong>' + esc(col) + '</strong> matches unit #' + last.n + '. Scan the next unit.', 'ok'); beep(true); flash(true); return; }
      bad('Unit #' + last.n + ' (' + esc(last.item) + ') was saved as <strong>' + esc(last.color) + '</strong>, you scanned <strong>' + esc(col) + '</strong>.');
      ask('Change unit #' + last.n + ' to ' + esc(col) + '?', [{ t: 'Change it', v: 'y' }, { t: 'Keep ' + last.color, v: '' }], async (k) => {
        if (!k) return; last.color = col; await persist(current); renderLoad(); scanMsg('Unit #' + last.n + ' color changed to ' + esc(col) + '.', 'ok');
      });
      return;
    }
    const exp = cur.item ? colorOfItem(cur.item) : '';
    if (exp && exp !== col) {
      return bad('Item ' + esc(cur.item) + ' is <strong>' + esc(exp) + '</strong>, but <strong>' + esc(col) + '</strong> was scanned. Check the unit label and the item.');
    }
    cur.color = col; cur.colorSrc = 'scan';
    renderSlots();
    if (trySave()) return;
    scanMsg('Color <strong>' + esc(col) + '</strong>. ' + nextHint(), ''); beep(true); flash(true);
  }
  async function applyQty(n) {
    const last = recentLast();
    if (curEmpty() && last) {
      if (Number(last.qty) === n) { scanMsg('Qty ' + n + ' for unit #' + last.n + '. Scan the next unit.', 'ok'); beep(true); return; }
      last.qty = n; await persist(current); renderLoad();
      scanMsg('Unit #' + last.n + ' qty set to <strong>' + n + '</strong>.', 'ok'); beep(true); flash(true); return;
    }
    if (!cur.item) return bad('Scan the item first, then the qty.');
    cur.qty = n; cur.qtySet = true;
    renderSlots();
    if (trySave()) return;
    scanMsg('Qty <strong>' + n + '</strong>. ' + nextHint(), ''); beep(true);
  }
  function nextHint() {
    const miss = missing();
    return miss.length ? 'Next: <strong>' + miss.join(', ') + '</strong>.' : '';
  }
  function missing() {
    const m = [];
    if (!cur.item) m.push('item');
    if (!cur.vin && (!cur.item || isUnitItem(cur.item))) m.push('VIN');
    // The color barcode is always scanned (BirdsEye needs it); the item number only tells us what to expect
    if (cur.colorSrc !== 'scan' && (!cur.item || isUnitItem(cur.item))) m.push('color');
    if (cur.item && needQty(cur.item) && !cur.qtySet) m.push('qty');
    return m;
  }
  const canSave = () => !!cur.item && missing().length === 0;
  function trySave(note) { if (canSave()) { saveUnit(note); return true; } return false; }

  async function saveUnit(note) {
    if (!current || locked()) return;
    if (!canSave()) return bad('Still need: ' + missing().join(', ') + '.');
    const u = {
      id: uid(), n: current.lines.reduce((m, x) => Math.max(m, x.n), 0) + 1,
      item: cur.item, item_desc: cur.item_desc, lot: current.lot, vin: cur.vin, color: cur.color, qty: cur.qty || 1,
      scanned_at: new Date().toISOString(), scanned_by: userName()
    };
    current.lines.push(u);
    lastUnitId = u.id; lastUnitAt = Date.now();
    cur = emptyCur();
    await persist(current);
    renderLoad();
    const qty = current.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const over = current.expected_pcs && qty > +current.expected_pcs ? ' <strong>More than the BOL shows (' + esc(current.expected_pcs) + ').</strong>' : '';
    const done = current.expected_pcs && qty === +current.expected_pcs ? ' That is all ' + qty + ' on the BOL.' : '';
    scanMsg('Saved #' + u.n + ': ' + esc(u.item) + ' | ' + esc(u.vin || '-') + ' | ' + esc(u.color || '-') + (u.qty !== 1 ? ' | qty ' + u.qty : '') + '.' +
      (note || '') + over + done + (done || over ? '' : ' Scan the next unit.'), over || note ? 'err' : 'ok');
    beep(over || note ? 'warn' : true); flash(!(over || note));
  }

  function renderUnits() {
    const L = current, lk = locked();
    const qty = L.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    $('unitCountLbl').textContent = '(' + qty + (L.expected_pcs ? ' of ' + L.expected_pcs : '') + ')';
    const rows = L.lines.slice().sort((a, b) => b.n - a.n);
    $('unitBody').innerHTML = rows.length ? rows.map((u) =>
      '<tr class="' + (u.id === lastUnitId ? 'fresh' : '') + '"><td class="n">' + u.n + '</td><td><strong class="vin">' + esc(u.vin || '(no VIN)') + '</strong>' +
      (L.bol_vins.length && u.vin && !L.bol_vins.includes(u.vin) ? ' <span class="tag-bad">not on BOL</span>' : '') +
      '<div class="sub">' + esc(u.item) + ' &middot; ' + esc(u.color || '-') + ' &middot; qty ' + esc(u.qty) + ' &middot; ' + esc(fmtTime(u.scanned_at)) + '</div></td><td>' +
      (lk ? '' : '<button class="del-btn" data-id="' + esc(u.id) + '">Remove</button>') + '</td></tr>').join('')
      : '<tr><td colspan="3" class="meta">No units scanned yet.</td></tr>';
    const by = {};
    L.lines.forEach((l) => { const k = l.item + ' ' + l.color; by[k] = (by[k] || 0) + (Number(l.qty) || 0); });
    $('itemSummary').innerHTML = Object.keys(by).length ? 'By item: ' + Object.keys(by).sort().map((k) => '<span>' + esc(k) + ': <strong>' + by[k] + '</strong></span>').join('') : '';
  }
  function renderBolCheck() {
    const L = current;
    if (!L.bol_vins.length) { $('bolCheck').hidden = true; return; }
    const got = new Set(L.lines.map((l) => l.vin));
    const n = L.bol_vins.filter((v) => got.has(v)).length;
    $('bolCheck').hidden = false;
    $('bolCheck').innerHTML = '<strong>VINs on the BOL: ' + n + ' of ' + L.bol_vins.length + ' scanned</strong>' +
      L.bol_vins.map((v) => '<div class="' + (got.has(v) ? 'yes' : 'no') + '">' + esc(v) + '</div>').join('') +
      '<div class="meta">Read from the BOL photo; a VIN that fails to read is left off this list.</div>';
  }

  // ---------- photos ----------
  function renderPhotos() {
    const lk = locked();
    $('photoGrid').innerHTML = current.photos.map((p, i) =>
      '<div class="photo"><img src="' + p.dataUrl + '" alt="' + esc(p.kind) + ' photo" data-i="' + i + '">' +
      '<span class="ph-tag' + (p.kind === 'Damage' ? ' dmg' : '') + '">' + esc(p.kind) + (p.up ? ' ✓' : '') + '</span>' +
      (lk ? '' : '<button class="ph-del" data-id="' + esc(p.id) + '" aria-label="Remove photo">Remove</button>') + '</div>').join('') ||
      '<div class="empty" style="grid-column:1/-1">No photos yet.</div>';
  }
  async function addPhoto(input, kind) {
    const file = input.files && input.files[0];
    input.value = '';
    if (!file || !current || locked()) return;
    if (current.photos.length >= CFG.photo.maxPerLoad) { alert('This load already has ' + CFG.photo.maxPerLoad + ' photos.'); return; }
    try {
      const p = await compress(file); URL.revokeObjectURL(p.srcUrl);
      let note = '';
      if (kind === 'Damage') note = (prompt('What is damaged? (unit #, VIN or a few words)') || '').trim().slice(0, 120);
      current.photos.push({ id: uid(), kind, dataUrl: p.dataUrl, w: p.w, h: p.h, note, taken_at: new Date().toISOString(), up: false });
      await persist(current);
      renderLoad();
      beep(true);
    } catch (e) { alert(e.message || 'Could not add the photo.'); }
  }

  // ---------- close / send ----------
  function checks() {
    const L = current;
    const qty = L.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    const bol = L.photos.filter((p) => p.kind === 'BOL').length;
    const lp = L.photos.filter((p) => p.kind === 'Load').length;
    const out = [
      [!!L.po, 'PO: ' + (L.po || 'missing')],
      [bol > 0, bol ? bol + ' BOL photo' + (bol > 1 ? 's' : '') : 'No BOL photo'],
      [lp >= CFG.minLoadPhotos, lp + ' load photo' + (lp === 1 ? '' : 's') + ' (need ' + CFG.minLoadPhotos + ')'],
      [qty > 0, qty + ' unit' + (qty === 1 ? '' : 's') + ' scanned']
    ];
    if (L.expected_pcs) out.push([+L.expected_pcs === qty, 'BOL shows ' + L.expected_pcs + ', scanned ' + qty]);
    if (L.bol_vins.length) { const got = new Set(L.lines.map((l) => l.vin)); const miss = L.bol_vins.filter((v) => !got.has(v)).length; out.push([miss === 0, miss ? miss + ' VIN' + (miss > 1 ? 's' : '') + ' from the BOL not scanned' : 'Every VIN on the BOL scanned']); }
    out.push([signedIn(), signedIn() ? 'Signed in as ' + settings.name : 'Not signed in (it will wait on this device)']);
    return out;
  }
  function renderSend() {
    const L = current, s = L.sync || {}, lk = locked();
    $('checklist').innerHTML = checks().map(([ok, t]) => '<li class="' + (ok ? '' : 'no') + '">' + esc(t) + '</li>').join('');
    $('checklist').hidden = true;   // the 5 steps show this now; closing lists anything missing
    $('reopenBtn').hidden = !lk || !!s.emailed;
    $('resendBtn').hidden = !s.emailed;
    let html = '';
    if (lk && s.emailed) html = '<div class="sent-box"><strong>Emailed ' + esc(fmtDate(s.emailed_at)) + '</strong>' + (s.office_ref ? '<br>Office reference: <strong>' + esc(s.office_ref) + '</strong>' : '') + (s.email_to ? '<br>To: ' + esc(s.email_to) : '') + '</div>';
    else if (lk && s.error) html = '<div class="fail-box">Not sent yet: ' + esc(s.error) + '<br>It keeps trying while the app is open with signal.</div>';
    else if (lk) html = '<div class="fail-box wait">Closed. ' + (signedIn() ? (navigator.onLine ? 'Sending now...' : 'Waiting for signal to send.') : 'Waiting: sign in on the home screen to send.') + '</div>';
    $('sendResult').innerHTML = html;
  }
  function warningTexts(L) {
    const out = [];
    const qty = L.lines.reduce((s, l) => s + (Number(l.qty) || 0), 0);
    if (L.expected_pcs && +L.expected_pcs !== qty) out.push('BOL shows ' + L.expected_pcs + ' pcs, ' + qty + ' received.');
    if (L.bol_vins.length) {
      const got = new Set(L.lines.map((l) => l.vin));
      L.bol_vins.filter((v) => !got.has(v)).forEach((v) => out.push('VIN ' + v + ' is on the BOL but was not scanned.'));
      L.lines.filter((l) => l.vin && !L.bol_vins.includes(l.vin)).forEach((l) => out.push('Unit #' + l.n + ' VIN ' + l.vin + ' is not on the BOL VIN list.'));
    }
    L.lines.filter((l) => l.item && !ITEMS.has(l.item) && ITEMS.size).forEach((l) => out.push('Unit #' + l.n + ' item ' + l.item + ' is not on the CFMOTO item list.'));
    (L.sync && L.sync.warnings || []).forEach((w) => out.push(warnText(w)));
    const dmg = L.photos.filter((p) => p.kind === 'Damage');
    if (dmg.length) out.push(dmg.length + ' damage photo' + (dmg.length > 1 ? 's' : '') + (dmg.some((p) => p.note) ? ': ' + dmg.map((p) => p.note).filter(Boolean).join('; ') : '') + '.');
    return out;
  }
  async function onClose() {
    const L = current;
    if (cur.item || cur.vin) { if (!confirm('A unit is half scanned (' + (cur.item || cur.vin) + ') and will not be saved. Close anyway?')) return; cur = emptyCur(); }
    const bad = checks().filter(([ok]) => !ok).map(([, t]) => '- ' + t);
    if (bad.length && !confirm('Check before closing:\n' + bad.join('\n') + '\n\nClose and send anyway? (Add a note in Edit load info for a known short, over or damage.)')) return;
    if (!bad.length && !confirm('Close this load and send it to the office? It becomes read-only.')) return;
    busy(true, 'Building the PDF...');
    try {
      L.status = 'closed'; L.closed_at = new Date().toISOString(); L.closed_by = userName();
      await buildPacket(L);
      await persist(L);
    } catch (e) { alert('Could not build the PDF: ' + (e.message || e)); L.status = 'open'; L.closed_at = null; await persist(L); }
    busy(false);
    renderLoad();
    beep(true);
    kick(0);
  }
  async function buildPacket(L) {
    const url = window.Packet.build(Object.assign({}, L, { consignee_name: siteName(L.consignee), started_by: L.started_by || userName() }));
    L.packet = { id: uid(), dataUrl: url, up: false, built_at: new Date().toISOString() };
  }

  // ---------- sync ----------
  let syncing = false, kickTimer = null;
  function kick(ms) { clearTimeout(kickTimer); kickTimer = setTimeout(syncAll, ms == null ? 2500 : ms); }
  function loadPayload(L) {
    return {
      id: L.id, status: L.status, consignee: L.consignee, consignee_name: siteName(L.consignee), shipper: L.shipper,
      shipper_name: shipperName(L.shipper), bill_to: L.bill_to, po: L.po, order_no: L.order_no, bol_no: L.bol_no,
      arcbest_ref: L.arcbest_ref, carrier: L.carrier, trailer: L.trailer, seal: L.seal, expected_pcs: L.expected_pcs,
      lot: L.lot, arrived_on: L.arrived_on, notes: L.notes, bol_vins: L.bol_vins, closed_at: L.closed_at || '',
      closed_by: L.closed_by || '', device_id: settings.device, app_version: APP_VERSION, created_at: L.created_at, updated_at: L.updated_at
    };
  }
  function needsSync(L) {
    const s = L.sync || {};
    return s.dirty || !s.synced || L.photos.some((p) => !p.up) || (L.status === 'closed' && !s.emailed);
  }
  async function syncLoad(L) {
    const s = L.sync = L.sync || {};
    const save = async () => { await persist(L, false); if (current === L && !views.load.hidden) { renderSyncBanner(); renderSend(); renderPhotos(); renderSteps(); } };
    if (s.dirty || !s.synced) {
      const rev = L.rev;
      const r = await api('sync', { load: loadPayload(L), lines: L.lines.map((l) => ({ id: l.id, n: l.n, item: l.item, item_desc: l.item_desc, lot: l.lot, vin: l.vin, color: l.color, qty: l.qty, scanned_at: l.scanned_at, scanned_by: l.scanned_by })) });
      if (!r.ok) { s.error = r.message || 'Server refused the load.'; await save(); return; }
      s.synced = true; s.error = ''; s.at = new Date().toISOString(); s.warnings = r.warnings || [];
      if (L.rev === rev) s.dirty = false;
      await save();
    }
    for (const p of L.photos) {
      if (p.up) continue;
      const r = await api('photo', { load_id: L.id, photo: { id: p.id, kind: p.kind, mime: 'image/jpeg', taken_at: p.taken_at, data: p.dataUrl.split(',')[1] } }, 120000);
      if (!r.ok) { s.error = r.message || 'Photo upload failed.'; await save(); return; }
      p.up = true; await save();
    }
    if (L.status !== 'closed' || s.emailed) return;
    if (!L.packet) await buildPacket(L);
    if (!L.packet.up) {
      const r = await api('photo', { load_id: L.id, photo: { id: L.packet.id, kind: 'Packet', mime: 'application/pdf', taken_at: L.packet.built_at, data: L.packet.dataUrl.split(',')[1] } }, 120000);
      if (!r.ok) { s.error = r.message || 'PDF upload failed.'; await save(); return; }
      L.packet.up = true; await save();
    }
    if (s.emailFailAt && Date.now() - s.emailFailAt < 5 * 60000) return;   // a failed email waits 5 minutes before trying again
    const r = await api('email', { load_id: L.id, lines: L.lines.length, photos: L.photos.length + 1, warnings: warningTexts(L) }, 120000);
    if (r.ok) { s.emailed = true; s.emailed_at = new Date().toISOString(); s.email_to = r.email_to || ''; s.office_ref = r.office_ref || ''; s.error = ''; s.emailFailAt = 0; }
    else if (r.error !== 'incomplete') { s.error = r.message || 'Email did not send.'; s.emailFailAt = Date.now(); }
    await save();
    if (r.ok && current === L) { scanMsg('Emailed to the office.', 'ok'); }
  }
  async function syncAll() {
    if (syncing || !navigator.onLine || !signedIn()) { updatePills(); return; }
    syncing = true;
    try {
      for (const L of loads.slice().sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''))) {
        if (!needsSync(L)) continue;
        try { await syncLoad(L); } catch (e) {
          if (!e.network) { L.sync.error = e.message; await persist(L, false); }
          break; // no signal: stop and try again later
        }
        if (!signedIn()) break;
      }
      settings.lastSync = new Date().toISOString(); saveSettings();
    } finally {
      syncing = false;
      updatePills();
      if (current && !views.load.hidden) { renderSyncBanner(); renderSend(); }
      else if (!views.home.hidden) renderHome();
    }
  }
  function updatePills() {
    const n = loads.filter(needsSync).length;
    $('queuePill').hidden = !n;
    $('queuePill').textContent = n + ' to sync';
  }

  // ---------- CSV / PDF ----------
  function csvCell(v) { const s = String(v == null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
  function download(url, name) {
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }
  function downloadCsv(L) {
    const head = ['Shipper', 'Consignee', 'Bill-to', 'PO', 'Order no', 'BOL', 'Line', 'Item', 'Lot', 'VIN', 'Color', 'Qty', 'Scanned at'];
    const rows = [head].concat(L.lines.slice().sort((a, b) => a.n - b.n).map((u) =>
      [L.shipper, L.consignee, L.bill_to, L.po, L.order_no, L.bol_no, u.n, u.item, u.lot, u.vin, u.color, u.qty, new Date(u.scanned_at).toLocaleString()]));
    const blob = new Blob([rows.map((r) => r.map(csvCell).join(',')).join('\r\n')], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    download(url, (L.po || 'load') + '.csv');
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  async function viewPdf(L) {
    busy(true, 'Building the PDF...');
    try {
      const url = L.packet && L.status === 'closed' ? L.packet.dataUrl
        : window.Packet.build(Object.assign({}, L, { consignee_name: siteName(L.consignee), started_by: L.started_by || userName() }));
      const blob = await (await fetch(url)).blob();
      const u = URL.createObjectURL(blob);
      const w = window.open(u, '_blank');
      if (!w) download(u, (L.po || 'load') + '.pdf');
      setTimeout(() => URL.revokeObjectURL(u), 120000);
    } catch (e) { alert('Could not build the PDF: ' + e.message); }
    busy(false);
  }

  // ---------- camera (stays open for several scans) ----------
  // ---------- busy overlay ----------
  let busyTimer = null;
  function busy(on, text) {
    $('busy').hidden = !on;
    clearInterval(busyTimer);
    if (on) {
      $('busyText').textContent = text || 'Working...';
      let w = 5; $('busyBar').style.width = w + '%';
      busyTimer = setInterval(() => { w = Math.min(92, w + (95 - w) * 0.1); $('busyBar').style.width = w + '%'; }, 300);
    }
  }

  // ---------- OCR files for offline use ----------
  const OCR_FILES = ['vendor/tesseract/worker.min.js', 'vendor/tesseract/core/tesseract-core-simd-lstm.wasm.js',
    'vendor/tesseract/core/tesseract-core-lstm.wasm.js', 'vendor/tesseract/lang/eng.traineddata.gz'];
  async function ocrInfo() {
    try {
      const c = await caches.open('lwh-receiving-ocr');
      const have = (await Promise.all(OCR_FILES.map((f) => c.match(new URL(f, location.href).href)))).filter(Boolean).length;
      $('ocrInfo').textContent = have === OCR_FILES.length ? 'BOL text reader: ready offline.' : 'BOL text reader: downloading for offline use (' + have + ' of ' + OCR_FILES.length + ')...';
      return have === OCR_FILES.length;
    } catch (e) { $('ocrInfo').textContent = ''; return false; }
  }
  async function warmOcr() {
    if (!navigator.onLine || await ocrInfo()) return;
    for (const f of OCR_FILES) { try { await fetch(f); } catch (e) { /* later */ } }
    ocrInfo();
  }

  // ---------- header clock + weather ----------
  const WX = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle',
    61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Light snow', 73: 'Snow', 75: 'Heavy snow',
    80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 95: 'Storms', 96: 'Storms, hail', 99: 'Storms, hail' };
  function tick() { $('clock').textContent = new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); }
  async function weather() {
    try {
      const w = CFG.weather;
      const j = await (await fetch('https://api.open-meteo.com/v1/forecast?latitude=' + w.lat + '&longitude=' + w.lon +
        '&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&temperature_unit=fahrenheit&timezone=auto&forecast_days=1')).json();
      $('wxNow').textContent = Math.round(j.current.temperature_2m) + '°F ' + (WX[j.current.weather_code] || '');
      const rain = j.daily.precipitation_probability_max && j.daily.precipitation_probability_max[0];
      $('wxDay').textContent = 'H ' + Math.round(j.daily.temperature_2m_max[0]) + ' / L ' + Math.round(j.daily.temperature_2m_min[0]) + (rain ? ' | ' + rain + '% rain' : '');
    } catch (e) { /* optional */ }
  }
  function net() {
    const on = navigator.onLine;
    $('netPill').textContent = on ? 'Online' : 'No signal';
    $('netPill').className = 'pill ' + (on ? 'pill-ok' : 'pill-bad');
    if (on) { kick(500); if (!views.home.hidden) renderWho(); }
    if (current && !views.load.hidden) { renderSyncBanner(); renderSend(); }
  }

  // ---------- events ----------
  $('backBtn').addEventListener('click', () => { ocrRun++; renderHome(); });
  $('siBtn').addEventListener('click', signIn);
  $('siPin').addEventListener('keydown', (e) => { if (e.key === 'Enter') signIn(); });
  $('gBtn').addEventListener('click', guestSignIn);
  $('gCode').addEventListener('keydown', (e) => { if (e.key === 'Enter') guestSignIn(); });
  $('siOffline').addEventListener('click', () => {
    const n = (prompt('Your name (for the load records):', settings.localName || '') || '').trim();
    if (!n) return;
    settings.localName = n; settings.offlineOk = true; saveSettings(); renderHome();
  });
  $('newPhoto').addEventListener('change', (e) => newFromPhoto(e.target));
  $('newManual').addEventListener('click', () => openForm(newLoad(), false));
  $('headForm').addEventListener('submit', submitForm);
  $('formCancel').addEventListener('click', () => { ocrRun++; editing && current ? openLoad(current) : renderHome(); });
  $('headForm').addEventListener('input', (e) => { e.target.classList.remove('ocr-filled', 'ocr-conflict'); if (e.target.id === 'fPo' || e.target.id === 'fBol') apptCheck(); });
  $('fAppt').addEventListener('change', (e) => { const a = (fillAppts.near || [])[+e.target.value]; if (e.target.value !== '' && a) useAppt(a); });
  $('apptCheck').addEventListener('click', (e) => { const b = e.target.closest('[data-appt]'); if (b && apptCheck.cands) useAppt(apptCheck.cands[+b.dataset.appt]); });
  $('ocrImg').addEventListener('click', () => { $('viewerImg').src = $('ocrImg').src; $('viewer').hidden = false; });
  $('loadList').addEventListener('click', (e) => {
    const b = e.target.closest('.load-item'); if (!b) return;
    const L = loads.find((x) => x.id === b.dataset.id); if (L) openLoad(L);
  });
  $('editHeadBtn').addEventListener('click', () => openForm(current, true));
  $('scanIn').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const v = e.target.value; e.target.value = '';
    handleScan(v);
  });
  $('scanStartBtn').addEventListener('click', openGuide);
  $('gDone').addEventListener('click', closeGuide);
  $('gCamToggle').addEventListener('click', () => { camWanted = !camOn; if (camOn) bluetoothMode(); else startCam(); });
  $('gType').addEventListener('click', () => {
    const m = missing();
    const k = !cur.item ? 'item' : m.includes('VIN') ? 'vin' : m.includes('color') ? 'color' : 'qty';
    const v = prompt('Type the ' + (k === 'vin' ? 'VIN' : k) + ':');
    if (v && v.trim()) handleScan(k === 'color' ? v : v.replace(/\s+/g, ''));
  });
  $('pickBox').addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]'); if (!b) return;
    const fn = pending; clearAsk();
    if (fn) fn(b.dataset.pick);
    if (!camOn) $('scanIn').focus();
  });
  $('saveUnitBtn').addEventListener('click', () => { if (canSave()) saveUnit(); else bad('Still need: ' + missing().join(', ') + '.'); });
  $('clearUnitBtn').addEventListener('click', () => { cur = emptyCur(); clearAsk(); seen.clear(); renderSlots(); scanMsg('Started over. Scan the item.', ''); if (!camOn) $('scanIn').focus(); });
  $('slots').addEventListener('click', (e) => {
    const s = e.target.closest('.slot'); if (!s || locked()) return;
    const k = s.dataset.k;
    if (k === 'lot') { openForm(current, true); return; }
    const v = prompt('Type the ' + (k === 'vin' ? 'VIN' : k) + ':', cur[k] || '');
    if (v == null || !v.trim()) return;
    const t = k === 'color' ? norm(v).replace(/\s+/g, ' ') : norm(v).replace(/\s+/g, '');
    if (k === 'item') applyItem(t, !ITEMS.has(t));
    else if (k === 'vin') { const c = classify(t); if (c.kind === 'vin') applyVin(c.v); else bad('That is not a valid VIN (17 characters and the check digit must match).'); }
    else if (k === 'color') { const c = canonColor(t); if (c) applyColor(c); else bad(esc(t) + ' is not one of the colors: ' + COLORS.join(', ') + '.'); }
    else if (k === 'qty') { const n = parseInt(t, 10); if (n > 0 && n < 1000) applyQty(n); else bad('Qty must be a number.'); }
  });
  $('unitBody').addEventListener('click', async (e) => {
    const b = e.target.closest('.del-btn'); if (!b || locked()) return;
    const u = current.lines.find((x) => x.id === b.dataset.id); if (!u) return;
    if (!confirm('Remove unit #' + u.n + ' (' + u.vin + ')?')) return;
    current.lines = current.lines.filter((x) => x.id !== u.id);
    await persist(current); renderLoad();
    scanMsg('Removed unit #' + u.n + '.', '');
  });
  $('phBol').addEventListener('change', (e) => addPhoto(e.target, 'BOL'));
  $('phLoad').addEventListener('change', (e) => addPhoto(e.target, 'Load'));
  $('phDamage').addEventListener('change', (e) => addPhoto(e.target, 'Damage'));
  $('photoGrid').addEventListener('click', async (e) => {
    const del = e.target.closest('.ph-del');
    if (del && !locked()) {
      if (!confirm('Remove this photo?')) return;
      current.photos = current.photos.filter((p) => p.id !== del.dataset.id);
      await persist(current); renderLoad(); return;
    }
    const img = e.target.closest('img');
    if (img) { $('viewerImg').src = img.src; $('viewer').hidden = false; }
  });
  $('viewerClose').addEventListener('click', () => { $('viewer').hidden = true; });
  $('viewer').addEventListener('click', (e) => { if (e.target.id === 'viewer') $('viewer').hidden = true; });
  $('closeBtn').addEventListener('click', onClose);
  $('reopenBtn').addEventListener('click', async () => {
    if (current.sync && current.sync.emailed) return;
    if (!confirm('Reopen this load to fix it? It is not sent yet.')) return;
    current.status = 'open'; current.closed_at = null; current.closed_by = ''; current.packet = null;
    await persist(current); renderLoad();
  });
  $('resendBtn').addEventListener('click', async () => {
    if (!confirm('Email this load to the office again?')) return;
    try {
      busy(true, 'Emailing...');
      const r = await api('email', { load_id: current.id, resend: true, lines: current.lines.length, photos: current.photos.length + 1, warnings: warningTexts(current) }, 120000);
      busy(false);
      alert(r.ok ? 'Sent to ' + (r.email_to || 'the office') + '.' : 'Not sent: ' + (r.message || 'error'));
    } catch (e) { busy(false); alert(e.message); }
  });
  $('pdfBtn').addEventListener('click', () => viewPdf(current));
  $('csvBtn').addEventListener('click', () => downloadCsv(current));
  $('deleteBtn').addEventListener('click', async () => {
    const L = current, sent = L.sync && L.sync.emailed;
    const msg = sent ? 'Remove PO ' + L.po + ' from this device? (The office email and Supabase copy stay.)'
      : 'Delete PO ' + (L.po || '') + '? It has NOT been emailed. ' + L.lines.length + ' units and ' + L.photos.length + ' photos on this device will be lost.';
    if (!confirm(msg)) return;
    if (!sent && (prompt('Type DELETE to confirm.') || '').trim().toUpperCase() !== 'DELETE') return;
    await dbDel(L.id);
    loads = loads.filter((x) => x.id !== L.id);
    updatePills(); renderHome();
  });
  $('saveSettingsBtn').addEventListener('click', () => {
    settings.showBackup = $('sShowBackup').checked;
    settings.site = $('sSite').value;
    if (!sites().some((c) => c.code === settings.site)) settings.site = sites()[0].code;
    settings.localName = $('sName').value.trim();
    settings.autoColor = $('sAutoColor').checked;
    settings.askQty = $('sAskQty').checked;
    saveSettings(); renderHome();
    $('settingsMsg').textContent = 'Saved.';
  });
  $('syncNowBtn').addEventListener('click', async () => {
    if (!signedIn()) { $('settingsMsg').textContent = 'Sign in first.'; return; }
    if (!navigator.onLine) { $('settingsMsg').textContent = 'No signal right now.'; return; }
    $('settingsMsg').textContent = 'Syncing...';
    loads.forEach((L) => { if (L.sync) L.sync.emailFailAt = 0; });
    await refreshMaster(); await syncAll();
    const n = loads.filter(needsSync).length;
    $('settingsMsg').textContent = n ? n + ' load' + (n > 1 ? 's' : '') + ' still waiting (see each load for why).' : 'Everything is synced.';
  });
  $('signOutBtn').addEventListener('click', async () => {
    const waiting = loads.filter(needsSync).length;
    if (!confirm((waiting ? waiting + ' load(s) have not finished syncing; they stay on this device. ' : '') + 'Sign out of this device?')) return;
    try { await api('logout', {}); } catch (e) { /* offline */ }
    settings.token = ''; settings.name = ''; settings.emp_id = null; saveSettings(); renderHome();
  });
  // Bluetooth / USB scanners type the barcode and press Enter. With the camera on there is no box to type in,
  // so catch the keystrokes here.
  let wedge = '', wedgeAt = 0;
  document.addEventListener('keydown', (e) => {
    if (!guideOn || !camOn) return;
    if (e.target.closest && e.target.closest('input, textarea, select')) return;
    const now = Date.now();
    if (now - wedgeAt > 300) wedge = '';
    wedgeAt = now;
    if (e.key === 'Enter') { if (wedge.length >= 1) { e.preventDefault(); const v = wedge; wedge = ''; handleScan(v); } return; }
    if (e.key.length === 1) wedge += e.key;
  });
  window.addEventListener('online', net);
  window.addEventListener('offline', net);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { tick(); if (navigator.onLine) kick(300); } });
  // Keep the scan box focused for hardware scanners (unless typing somewhere else)
  document.addEventListener('click', (e) => {
    if (!guideOn || camOn) return;
    if (e.target.closest('input, textarea, select, button, label, a, .slot')) return;
    $('scanIn').focus();
  });

  // ---------- service worker ----------
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').then((reg) => {
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        nw && nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) $('updateBar').hidden = false;
        });
      });
    }).catch(() => {});
    $('reloadBtn').addEventListener('click', () => location.reload());
  }

  // ---------- start ----------
  async function start() {
    $('verLbl').textContent = 'v' + APP_VERSION;
    try { loads = await dbAll(); } catch (e) { loads = []; alert('Device storage is not available (private browsing?). Loads cannot be saved in this mode.'); }
    for (const L of loads) {   // open loads started with the old Zero Street code
      if (L.consignee === 'LWHZER' && L.status !== 'closed') { L.consignee = 'LWHZE'; await persist(L); }
    }
    loads.forEach((L) => { L.lines = L.lines || []; L.photos = L.photos || []; L.bol_vins = L.bol_vins || []; L.bol_items = L.bol_items || []; L.sync = L.sync || { dirty: true }; });
    const cutoff = Date.now() - CFG.keepSentDays * 86400000;
    for (const L of loads.filter((x) => x.sync.emailed && Date.parse(x.sync.emailed_at) < cutoff)) await dbDel(L.id);
    loads = loads.filter((x) => !(x.sync.emailed && Date.parse(x.sync.emailed_at) < cutoff));
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
    updatePills();
    renderHome();
    tick(); setInterval(tick, 15000);
    weather(); setInterval(weather, 30 * 60000);
    net();
    if (signedIn() && navigator.onLine) { api('me', {}).then(() => renderWho()).catch(() => {}); refreshMaster().then(syncLine); }
    setInterval(() => { if (navigator.onLine) syncAll(); }, 30000);
    setTimeout(warmOcr, 4000);
    setTimeout(() => window.LWHScanner && window.LWHScanner.warm(), 2500);
  }
  start();

  // for tests
  window.__rcv = { classify, handleScan, get current() { return current; }, get cur() { return cur; }, syncAll, settings };
})();
