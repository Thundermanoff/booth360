'use strict';
/* Booth360 share station (iPad).
 * Paired with the booth phone through a QR code that carries the settings in the URL hash.
 * The phone announces each uploaded video on an ntfy.sh topic; this page listens and shows it. */
(() => {
  const $ = (s) => document.querySelector(s);
  // Scanning the pairing QR in a tab that already shows this page only changes the # part,
  // which Safari treats as a jump within the page; reload so the new pairing is read.
  addEventListener('hashchange', () => location.reload());
  const CLOUD_RE = /^[a-z0-9_-]{1,64}$/i, ID_RE = /^[A-Za-z0-9_\-/]{1,200}$/;
  const BACK_TO_LATEST_MS = 45_000;

  // --- pairing config: #p=<base64 JSON> from the phone, remembered afterwards ---
  function decode(h) {
    try { return JSON.parse(decodeURIComponent(escape(atob(h.replace(/-/g, '+').replace(/_/g, '/'))))); } catch (_) { return null; }
  }
  function validCfg(c) { return !!c && /^[A-Za-z0-9_-]{8,64}$/.test(c.topic || ''); }

  // Pairing without the camera (works inside the home-screen app, which has its own storage):
  // show a 6-digit code, listen on a short-lived ntfy topic, and let the phone send the settings there.
  function startCodePairing() {
    $('#unpaired').hidden = false;
    let code = sessionStorage.getItem('booth360.pairCode');
    if (!/^\d{6}$/.test(code || '')) {
      const a = new Uint32Array(1); crypto.getRandomValues(a);
      code = String(a[0] % 1e6).padStart(6, '0');
      sessionStorage.setItem('booth360.pairCode', code);
    }
    $('#pairCode').textContent = code.slice(0, 3) + ' ' + code.slice(3);
    const es = new EventSource('https://ntfy.sh/booth360-pair-' + code + '/sse');
    es.onopen = () => { $('#pairStatus').textContent = 'Waiting for the phone…'; };
    es.onerror = () => { $('#pairStatus').textContent = 'Connecting…'; };
    es.onmessage = (m) => {
      try {
        const d = JSON.parse(m.data);
        if (d.event !== 'message') return;
        const c = JSON.parse(d.message);
        if (!validCfg(c)) return;
        localStorage.setItem('booth360.station', JSON.stringify({ topic: c.topic, c: c.c || '', e: c.e || '', s: c.s || '', t: c.t || '', k: c.k || '' }));
        sessionStorage.removeItem('booth360.pairCode');
        es.close();
        location.replace(location.pathname); // reload, paired
      } catch (_) { /* not a pairing message */ }
    };
  }

  const fromHash = new URLSearchParams(location.hash.slice(1)).get('p');
  let cfg = fromHash ? decode(fromHash) : null;
  if (validCfg(cfg)) localStorage.setItem('booth360.station', JSON.stringify(cfg));
  else cfg = JSON.parse(localStorage.getItem('booth360.station') || 'null');
  if (!validCfg(cfg)) { startCodePairing(); return; }
  $('#app').hidden = false;
  if (cfg.e) $('#event').textContent = cfg.e;

  // --- videos, grouped into events (subject + start time) ---
  // video: {c, id, e: event name, at: recorded ms, ev: event id, es: event start ms}
  const videos = new Map();
  let current = null, currentEvent = null, lastTouch = 0;
  JSON.parse(localStorage.getItem('booth360.station.videos') || '[]').forEach((v) => videos.set(v.id, v));

  // Videos sent straight from the iPhone (no cloud) are kept in this iPad's own storage.
  const dbp = new Promise((res, rej) => {
    const r = indexedDB.open('booth360-station', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const idb = (mode, fn) => dbp.then((db) => new Promise((res, rej) => {
    const t = db.transaction('blobs', mode), q = fn(t.objectStore('blobs'));
    t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error);
  }));
  const urls = new Map();
  async function localUrl(id) {
    if (urls.has(id)) return urls.get(id);
    const blob = await idb('readonly', (o) => o.get(id));
    if (!blob) return '';
    const u = URL.createObjectURL(blob); urls.set(id, u); return u;
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  async function onDirectVideo(meta, blob) {
    const id = 'local-' + String(meta.id).replace(/\D/g, '').slice(0, 20);
    if (!videos.has(id)) await idb('readwrite', (o) => o.put(blob, id));
    $('#conn').className = 'live'; $('#conn').textContent = 'Live';
    addVideo({ local: true, id, e: meta.e, at: Number(meta.at) || Date.now(), ev: meta.ev, es: meta.es }, true);
  }
  const onDirectProgress = (f) => { $('#conn').className = 'live'; $('#conn').textContent = 'Receiving video… ' + Math.round(f * 100) + '%'; };

  const base = (v) => 'https://res.cloudinary.com/' + v.c + '/video/upload/';
  const shareUrl = (v) => {
    const u = new URL('v.html', location.href); u.hash = ''; u.search = '';
    u.searchParams.set('c', v.c); u.searchParams.set('id', v.id);
    if (v.e) u.searchParams.set('e', v.e);
    return u.href;
  };
  const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };
  // Videos recorded before events existed are grouped by their event name and day.
  const eventKey = (v) => v.ev || 'old:' + (v.e || 'Videos') + ':' + dayKey(v.at);
  const fmtWhen = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const sorted = () => [...videos.values()].sort((a, b) => b.at - a.at);

  function events() {
    const map = new Map();
    for (const v of videos.values()) {
      const k = eventKey(v);
      const ev = map.get(k) || { key: k, name: v.e || 'Videos', started: v.es || v.at, latest: v, count: 0 };
      ev.count++;
      if (v.at > ev.latest.at) ev.latest = v;
      if (!v.es && v.at < ev.started) ev.started = v.at;
      map.set(k, ev);
    }
    if (pendingEvent && !map.has(pendingEvent.key)) map.set(pendingEvent.key, { ...pendingEvent, count: 0, latest: null });
    return [...map.values()].sort((a, b) => b.started - a.started);
  }
  let pendingEvent = null; // an event started on the phone that has no videos yet

  function save() { localStorage.setItem('booth360.station.videos', JSON.stringify(sorted().slice(0, 1000))); }

  function addVideo(raw, live, bulk) {
    if (!raw) return;
    const isLocal = raw.local === true && /^local-\d{1,20}$/.test(raw.id || '');
    if (!isLocal && (!CLOUD_RE.test(raw.c || '') || !ID_RE.test(raw.id || '') || String(raw.id).includes('..'))) return;
    const old = videos.get(raw.id);
    const v = {
      local: isLocal || undefined, c: isLocal ? undefined : raw.c, id: raw.id, e: String(raw.e || (old && old.e) || '').slice(0, 80),
      at: (old && old.at) || Number(raw.at) || Date.now(),
      ev: /^[A-Za-z0-9_-]{1,80}$/.test(raw.ev || '') ? raw.ev : (old && old.ev) || undefined,
      es: Number(raw.es) || (old && old.es) || undefined,
    };
    videos.set(v.id, v);
    if (bulk) return;
    save();
    // A new video takes over the screen, unless a guest is busy typing their email right now.
    const typing = document.activeElement === $('#email') && Date.now() - lastTouch < 20_000;
    if (!current || (!old && live && !typing)) { openEvent(eventKey(v), v, live); return; }
    renderStrip();
  }

  function openEvent(key, video, fresh) {
    currentEvent = key;
    const ev = events().find((x) => x.key === key);
    $('#event').textContent = ev ? ev.name : (cfg.e || '360 Booth');
    $('#eventWhen').textContent = ev ? fmtWhen(ev.started) + (ev.count ? ' · ' + ev.count + (ev.count === 1 ? ' video' : ' videos') : '') : '';
    const v = video || (ev && ev.latest);
    if (v) select(v, fresh);
    else { current = null; $('#idle').hidden = false; $('#playerBox').hidden = true; $('#panel').hidden = true; $('#vid').removeAttribute('src'); }
    renderStrip();
    $('#eventsSheet').hidden = true;
  }

  function drawQR(canvas, text) {
    const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
    const n = qr.getModuleCount(), quiet = 4, cells = n + quiet * 2, px = Math.max(6, Math.floor(720 / cells));
    canvas.width = canvas.height = cells * px;
    const c = canvas.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) c.fillRect((k + quiet) * px, (r + quiet) * px, px, px);
  }

  let currentBlob = null;
  async function select(v, fresh) {
    current = v; currentBlob = null;
    $('#idle').hidden = true; $('#playerBox').hidden = false; $('#panel').hidden = false;
    $('#panelLocal').hidden = !v.local; $('#panelPublic').hidden = !!v.local;
    const vid = $('#vid');
    vid.classList.toggle('fresh', !!fresh);
    if (fresh) setTimeout(() => vid.classList.remove('fresh'), 4000);
    renderStrip();
    if (v.local) {
      vid.src = await localUrl(v.id);
      idb('readonly', (o) => o.get(v.id)).then((b) => { if (current === v) currentBlob = b; });
    } else {
      vid.src = base(v) + v.id + '.mp4';
      drawQR($('#qr'), shareUrl(v));
      $('#email').value = ''; setMsg('');
    }
    vid.play().catch(() => {});
  }
  // Save to Photos / AirDrop from the iPad's share sheet.
  $('#btnSaveLocal').onclick = async () => {
    if (!currentBlob || !current) return;
    const file = new File([currentBlob], 'booth360-' + current.id.replace('local-', '') + '.mp4', { type: currentBlob.type || 'video/mp4' });
    try {
      if (navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file] });
      else { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); }
    } catch (_) { /* cancelled */ }
  };

  const thumb = (v) => base(v) + 'so_2,w_200,h_356,c_fill/' + v.id + '.jpg';
  function thumbEl(v) {
    if (!v.local) { const img = document.createElement('img'); img.loading = 'lazy'; img.alt = ''; img.src = thumb(v); return img; }
    const el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'metadata';
    localUrl(v.id).then((u) => { if (u) el.src = u + '#t=0.5'; });
    return el;
  }
  function renderStrip() {
    const strip = $('#strip');
    strip.textContent = '';
    const list = sorted().filter((v) => eventKey(v) === currentEvent);
    for (const v of list) {
      const b = document.createElement('button');
      b.type = 'button';
      if (current && current.id === v.id) b.className = 'sel';
      const img = thumbEl(v);
      const t = document.createElement('span'); t.className = 't';
      t.textContent = new Date(v.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      b.append(img, t);
      b.onclick = () => { lastTouch = Date.now(); select(v, false); };
      strip.appendChild(b);
    }
  }

  // --- "All events": one folder per event, newest first ---
  function renderEvents() {
    const box = $('#eventsList');
    box.textContent = '';
    const evs = events();
    if (!evs.length) { box.textContent = 'No videos yet.'; return; }
    for (const ev of evs) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'evcard' + (ev.key === currentEvent ? ' sel' : '');
      let img;
      if (ev.latest) img = thumbEl(ev.latest); else { img = document.createElement('img'); img.className = 'empty'; img.alt = ''; }
      const txt = document.createElement('span'); txt.className = 'evtxt';
      const n = document.createElement('b'); n.textContent = ev.name;
      const w = document.createElement('span'); w.textContent = fmtWhen(ev.started);
      const c = document.createElement('span'); c.textContent = ev.count + (ev.count === 1 ? ' video' : ' videos');
      txt.append(n, w, c);
      b.append(img, txt);
      b.onclick = () => { lastTouch = Date.now(); openEvent(ev.key, null, false); };
      box.appendChild(b);
    }
  }
  $('#btnEvents').onclick = () => { renderEvents(); $('#eventsSheet').hidden = false; refreshFromCloud(); };
  $('#eventsClose').onclick = () => { $('#eventsSheet').hidden = true; };

  // --- older videos from Cloudinary's list of everything tagged "booth360" ---
  // Needs "Resource list" allowed in Cloudinary (Settings → Security); otherwise only what this iPad has seen.
  let cloudBusy = false;
  async function refreshFromCloud() {
    const cloud = cfg.c || (sorted()[0] && sorted()[0].c);
    if (!cloud || !CLOUD_RE.test(cloud) || cloudBusy) return;
    cloudBusy = true;
    try {
      const r = await fetch('https://res.cloudinary.com/' + cloud + '/video/list/booth360.json?t=' + Math.floor(Date.now() / 60000));
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      for (const x of j.resources || []) {
        const ctx = (x.context && (x.context.custom || x.context)) || {};
        addVideo({ c: cloud, id: x.public_id, e: ctx.event, ev: ctx.eventId, es: ctx.started, at: Date.parse(x.created_at) }, false, true);
      }
      save();
      $('#eventsHint').textContent = '';
      if (!$('#eventsSheet').hidden) renderEvents();
      if (!current) { const ev = events()[0]; if (ev) openEvent(ev.key, null, false); } else renderStrip();
    } catch (e) {
      $('#eventsHint').textContent = 'Showing the events this iPad has seen. To list every older event too, allow “Resource list” in Cloudinary (Settings → Security).';
    } finally { cloudBusy = false; }
  }
  setInterval(refreshFromCloud, 120_000);

  // Wander back to the newest video when nobody has touched the screen for a while.
  ['pointerdown', 'keydown'].forEach((ev) => addEventListener(ev, () => { lastTouch = Date.now(); }, true));
  setInterval(() => {
    const latest = sorted()[0];
    const idle = Date.now() - lastTouch > BACK_TO_LATEST_MS;
    if (idle && latest && current && current.id !== latest.id) { $('#eventsSheet').hidden = true; openEvent(eventKey(latest), latest, false); }
    if (Date.now() - lastTouch > 60_000 && $('#email').value) { $('#email').value = ''; setMsg(''); } // privacy
  }, 5000);

  // --- email ---
  function setMsg(t, cls) { const m = $('#emailMsg'); m.textContent = t; m.className = cls || ''; }
  const emailReady = () => cfg.s && cfg.t && cfg.k;
  if (!emailReady()) $('#emailForm').hidden = true;
  $('#emailForm').onsubmit = async (e) => {
    e.preventDefault();
    const to = $('#email').value.trim().toLowerCase(), v = current;
    if (!v) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) { setMsg('Please check the email address.', 'err'); return; }
    setMsg('Sending…');
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ service_id: cfg.s, template_id: cfg.t, user_id: cfg.k,
            template_params: { to_email: to, video_url: shareUrl(v), event_name: v.e || cfg.e || 'our 360 booth' } }),
        });
        if (!r.ok) throw new Error((await r.text().catch(() => '')) || 'HTTP ' + r.status);
        if (current === v) { $('#email').value = ''; $('#email').blur(); }
        setMsg('Sent! Check your inbox (and spam folder).', 'ok');
        return;
      } catch (err) {
        if (attempt === 3) setMsg('Couldn’t send right now. Please scan the QR code instead.', 'err');
        else await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  };

  // --- live feed from the booth phone ---
  function connect() {
    const es = new EventSource('https://ntfy.sh/' + cfg.topic + '/sse?since=12h');
    let opened = false;
    let pingUntil = 0;
    const seen = new Set(); // ntfy replays recent messages after every reconnect: handle each once
    const setConn = (cls, text) => { if (Date.now() < pingUntil) return; $('#conn').className = cls; $('#conn').textContent = text; };
    es.onopen = () => { opened = true; setConn('live', 'Live'); };
    es.onerror = () => setConn('down', 'Reconnecting…');
    es.onmessage = (m) => {
      try {
        const d = JSON.parse(m.data);
        if (d.event !== 'message' || seen.has(d.id)) return;
        seen.add(d.id);
        const v = JSON.parse(d.message);
        if (v && v.t === 'booth360-ping' && Date.now() / 1000 - (d.time || 0) < 60) {
          pingUntil = 0; setConn('live ping', 'Connected to the booth phone ✓'); pingUntil = Date.now() + 8000;
          clearTimeout(es.pingT); es.pingT = setTimeout(() => { pingUntil = 0; setConn(es.readyState === 1 ? 'live' : 'down', es.readyState === 1 ? 'Live' : 'Reconnecting…'); }, 8000);
        }
        if (v && v.t === 'booth360') addVideo(v, opened && Date.now() / 1000 - (d.time || 0) < 120);
        const known = v && v.t === 'booth360-file' && videos.has('local-' + String(v.id).replace(/\D/g, '').slice(0, 20));
        if (v && !known && (v.t === 'rtc-offer' || v.t === 'booth360-file')) {
          Direct.handle(cfg.topic, d, v, onDirectVideo, onDirectProgress).catch((e) => console.warn('direct receive failed', e));
        }
        // The phone started a new event: show its (still empty) folder right away.
        if (v && v.t === 'booth360-event' && /^[A-Za-z0-9_-]{1,80}$/.test(v.ev || '') && Date.now() / 1000 - (d.time || 0) < 120) {
          pendingEvent = { key: v.ev, name: String(v.e || 'Event').slice(0, 80), started: Number(v.es) || Date.now() };
          if (!(document.activeElement === $('#email'))) openEvent(v.ev, null, false);
        }
      } catch (_) { /* ignore anything that isn't ours */ }
    };
  }
  connect();
  const first = sorted()[0];
  if (first) openEvent(eventKey(first), first, false);
  refreshFromCloud();
  if ('wakeLock' in navigator) {
    const lock = () => navigator.wakeLock.request('screen').catch(() => {});
    lock(); document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && lock());
  }
})();
