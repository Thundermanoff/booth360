'use strict';
/* Booth360 share station (iPad).
 * No pairing: the booth phone finds this station by itself (link.js) and sends every video it
 * has that this iPad doesn't. Videos are kept in this iPad's own storage, one folder per event.
 * Videos recorded without an event name go in "Old videos". */
(() => {
  const $ = (s) => document.querySelector(s);
  const BACK_TO_LATEST_MS = 45_000;
  const OLD = 'old-videos';

  // --- storage: blobs in IndexedDB, the list (small) in localStorage ---
  const dbp = new Promise((res, rej) => {
    const r = indexedDB.open('booth360-station', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  const idb = (mode, fn) => dbp.then((db) => new Promise((res, rej) => {
    const t = db.transaction('blobs', mode), q = fn(t.objectStore('blobs'));
    t.oncomplete = () => res(q && q.result); t.onerror = () => rej(t.error);
  }));
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});

  // video: {id: 'local-<ms>', e: event name, at: recorded ms, ev: event id, es: event start ms}
  const videos = new Map();
  JSON.parse(localStorage.getItem('booth360.station.videos') || '[]')
    .filter((v) => v && v.local && /^local-\d{1,20}$/.test(v.id)).forEach((v) => videos.set(v.id, v));
  const save = () => localStorage.setItem('booth360.station.videos', JSON.stringify([...videos.values()]));
  const urls = new Map();
  async function localUrl(id) {
    if (urls.has(id)) return urls.get(id);
    const blob = await idb('readonly', (o) => o.get(id));
    if (!blob) return '';
    const u = URL.createObjectURL(blob); urls.set(id, u); return u;
  }

  // --- folders: one per event (name + start time); no name = "Old videos" ---
  const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };
  const eventKey = (v) => !v.e ? OLD : v.ev || 'day:' + v.e + ':' + dayKey(v.at);
  const fmtWhen = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
  const sorted = () => [...videos.values()].sort((a, b) => b.at - a.at);
  let current = null, currentEvent = null, lastTouch = 0, pendingEvent = null;

  function events() {
    const map = new Map();
    for (const v of videos.values()) {
      const k = eventKey(v);
      const ev = map.get(k) || { key: k, name: k === OLD ? 'Old videos' : v.e, started: v.es || v.at, latest: v, count: 0 };
      ev.count++;
      if (v.at > ev.latest.at) ev.latest = v;
      if (!v.es && v.at < ev.started) ev.started = v.at;
      map.set(k, ev);
    }
    if (pendingEvent && !map.has(pendingEvent.key)) map.set(pendingEvent.key, { ...pendingEvent, count: 0, latest: null });
    // Newest event first; "Old videos" always last.
    return [...map.values()].sort((a, b) => (a.key === OLD) - (b.key === OLD) || b.started - a.started);
  }

  async function onVideo(meta, blob) {
    const id = 'local-' + meta.id;
    await idb('readwrite', (o) => o.put(blob, id));
    const v = { local: true, id, e: String(meta.e || '').slice(0, 80), at: Number(meta.at) || Number(meta.id),
      ev: /^[A-Za-z0-9_-]{1,80}$/.test(meta.ev || '') ? meta.ev : undefined, es: Number(meta.es) || undefined };
    const isNew = !videos.has(id);
    videos.set(id, v); save();
    // A brand-new recording takes over the screen; old ones being caught up arrive quietly.
    if (!current || (isNew && Date.now() - v.at < 5 * 60_000)) openEvent(eventKey(v), v, true);
    else { renderStrip(); if (!$('#eventsSheet').hidden) renderEvents(); }
  }
  function onEvent(m) {
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(m.ev || '')) return;
    pendingEvent = { key: m.ev, name: String(m.e || 'Event').slice(0, 80), started: Number(m.es) || Date.now() };
    openEvent(m.ev, null, false);
  }
  // Everything this iPad has: the list, double-checked against the stored files.
  async function haveIds() {
    const keys = new Set(await idb('readonly', (o) => o.getAllKeys()));
    for (const id of [...videos.keys()]) if (!keys.has(id)) videos.delete(id);
    save();
    return [...videos.keys()].map((id) => id.replace('local-', ''));
  }

  function openEvent(key, video, fresh) {
    currentEvent = key;
    const ev = events().find((x) => x.key === key);
    $('#event').textContent = ev ? ev.name : '360 Booth';
    $('#eventWhen').textContent = ev ? (key === OLD ? '' : fmtWhen(ev.started) + ' · ') + ev.count + (ev.count === 1 ? ' video' : ' videos') : '';
    const v = video || (ev && ev.latest);
    if (v) select(v, fresh);
    else { current = null; $('#idle').hidden = false; $('#playerBox').hidden = true; $('#panel').hidden = true; $('#vid').removeAttribute('src'); }
    renderStrip();
    $('#eventsSheet').hidden = true;
  }

  let currentBlob = null;
  async function select(v, fresh) {
    current = v; currentBlob = null;
    $('#idle').hidden = true; $('#playerBox').hidden = false; $('#panel').hidden = false;
    const vid = $('#vid');
    vid.classList.toggle('fresh', !!fresh);
    if (fresh) setTimeout(() => vid.classList.remove('fresh'), 4000);
    renderStrip();
    vid.src = await localUrl(v.id);
    idb('readonly', (o) => o.get(v.id)).then((b) => { if (current === v) currentBlob = b; });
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

  function thumbEl(v) {
    const el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'metadata';
    localUrl(v.id).then((u) => { if (u) el.src = u + '#t=0.5'; });
    return el;
  }
  function renderStrip() {
    const strip = $('#strip');
    strip.textContent = '';
    for (const v of sorted().filter((x) => eventKey(x) === currentEvent)) {
      const b = document.createElement('button');
      b.type = 'button';
      if (current && current.id === v.id) b.className = 'sel';
      const t = document.createElement('span'); t.className = 't';
      t.textContent = currentEvent === OLD ? new Date(v.at).toLocaleDateString([], { month: 'short', day: 'numeric' })
        : new Date(v.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      b.append(thumbEl(v), t);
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
      const w = document.createElement('span'); w.textContent = ev.key === OLD ? 'No event name' : fmtWhen(ev.started);
      const c = document.createElement('span'); c.textContent = ev.count + (ev.count === 1 ? ' video' : ' videos');
      txt.append(n, w, c);
      b.append(img, txt);
      b.onclick = () => { lastTouch = Date.now(); openEvent(ev.key, null, false); };
      box.appendChild(b);
    }
  }
  $('#btnEvents').onclick = () => { renderEvents(); $('#eventsSheet').hidden = false; };
  $('#eventsClose').onclick = () => { $('#eventsSheet').hidden = true; };

  // Wander back to the newest video when nobody has touched the screen for a while.
  ['pointerdown', 'keydown'].forEach((ev) => addEventListener(ev, () => { lastTouch = Date.now(); }, true));
  setInterval(() => {
    const latest = sorted()[0];
    if (Date.now() - lastTouch > BACK_TO_LATEST_MS && latest && current && current.id !== latest.id) {
      $('#eventsSheet').hidden = true; openEvent(eventKey(latest), latest, false);
    }
  }, 5000);

  // --- the link to the booth phone ---
  const setConn = (st, text) => { $('#conn').className = st === 'linked' || st === 'ready' ? 'live' : st === 'away' ? 'down' : ''; $('#conn').textContent = text; };
  BoothLink.station({
    ids: haveIds, video: onVideo, event: onEvent, status: setConn,
    progress: (f) => { $('#conn').className = 'live'; $('#conn').textContent = 'Receiving video… ' + Math.round(f * 100) + '%'; },
  });

  const first = sorted()[0];
  if (first) openEvent(eventKey(first), first, false);
  if ('wakeLock' in navigator) {
    const lock = () => navigator.wakeLock.request('screen').catch(() => {});
    lock(); document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && lock());
  }
})();
