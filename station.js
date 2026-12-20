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
  // Every video gets its own secret key: its QR code only opens that one video.
  const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join('');
  for (const v of videos.values()) if (!/^[a-z0-9]{8,32}$/.test(v.k || '')) v.k = newKey();
  const save = () => localStorage.setItem('booth360.station.videos', JSON.stringify([...videos.values()]));
  save(); // keep the keys just given, so QR codes stay the same after a reload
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

  // Thumbnail ('t', the video's 5th frame) and photos ('p0'..'p19') arrive just before their video.
  const extraKey = (vid, k) => vid + '-' + k;
  const extras = (vid) => idb('readonly', (o) => o.getAllKeys(IDBKeyRange.bound(vid + '-', vid + '-~')));
  async function onExtra(id, k, blob) { await idb('readwrite', (o) => o.put(blob, extraKey('local-' + id, k))); }
  async function onVideo(meta, blob) {
    const id = 'local-' + meta.id;
    await idb('readwrite', (o) => o.put(blob, id));
    const ex = await extras(id);
    const v = { local: true, id, k: (videos.get(id) || {}).k || newKey(), thumb: ex.includes(extraKey(id, 't')) || undefined,
      photos: ex.filter((x) => /-p\d+$/.test(x)).length || undefined, e: String(meta.e || '').slice(0, 80), at: Number(meta.at) || Number(meta.id),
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
  // Deleted here on purpose: the phone must not send these again.
  const deleted = new Set(JSON.parse(localStorage.getItem('booth360.station.deleted') || '[]'));
  // Everything this iPad has: the list, double-checked against the stored files.
  async function haveIds() {
    const keys = new Set(await idb('readonly', (o) => o.getAllKeys()));
    for (const id of [...videos.keys()]) if (!keys.has(id)) videos.delete(id);
    save();
    return [...videos.keys()].map((id) => id.replace('local-', '')).concat([...deleted]);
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

  // The QR code opens get.html on the guest's phone, which downloads this one video from this iPad.
  // Once the phone has put the video online, the code downloads it from there (works on any network);
  // otherwise, or if that fails, straight from this iPad.
  const guestUrl = (v) => {
    const u = new URL('get.html', location.href); u.hash = '';
    const q = new URLSearchParams(); if (v.cc) { q.set('c', v.cc); q.set('p', v.cp); q.set('n', v.cn || 0); }
    q.set('v', v.id.replace('local-', '') + '.' + v.k); u.search = '?' + q.toString(); return u.href;
  };
  function onCloud(m) {
    const v = videos.get('local-' + m.id); if (!v || (v.cc === m.c && v.cp === m.p && v.cn === Number(m.n))) return;
    v.cc = m.c; v.cp = m.p; v.cn = Number(m.n); save();
    if (current === v) drawQR($('#qr'), guestUrl(v));
  }
  function drawQR(canvas, text) {
    const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
    const n = qr.getModuleCount(), quiet = 4, cells = n + quiet * 2, px = Math.max(6, Math.floor(720 / cells));
    canvas.width = canvas.height = cells * px;
    const c = canvas.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) c.fillRect((k + quiet) * px, (r + quiet) * px, px, px);
    canvas.dataset.url = text;
  }
  async function guestBlob(id, key) {
    const v = videos.get('local-' + id);
    if (!v || v.k !== key) return null;
    const video = await idb('readonly', (o) => o.get(v.id));
    const photos = [];
    for (let i = 0; i < (v.photos || 0); i++) { const b = await idb('readonly', (o) => o.get(extraKey(v.id, 'p' + i))); if (b) photos.push(b); }
    return { video, photos };
  }
  // The still shown for a video: its 5th frame, made on the phone while recording.
  async function thumbUrl(v) {
    if (!v.thumb) return '';
    const k = extraKey(v.id, 't');
    if (urls.has(k)) return urls.get(k);
    const b = await idb('readonly', (o) => o.get(k));
    if (!b) return '';
    const u = URL.createObjectURL(b); urls.set(k, u); return u;
  }

  let currentBlob = null;
  async function select(v, fresh) {
    current = v; currentBlob = null;
    $('#idle').hidden = true; $('#playerBox').hidden = false; $('#panel').hidden = false;
    const vid = $('#vid');
    vid.classList.toggle('fresh', !!fresh);
    if (fresh) setTimeout(() => vid.classList.remove('fresh'), 4000);
    renderStrip();
    drawQR($('#qr'), guestUrl(v));
    $('#photoNote').textContent = v.photos ? 'Video + ' + v.photos + ' photos' : '';
    // Show the still (5th frame); the video plays only when someone taps it.
    vid.pause(); vid.poster = await thumbUrl(v);
    vid.src = (await localUrl(v.id)) + (v.thumb ? '' : '#t=0.17');
    $('#playerBox').classList.remove('playing');
    idb('readonly', (o) => o.get(v.id)).then((b) => { if (current === v) currentBlob = b; });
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

  $('#btnDelete').onclick = async () => {
    const v = current; if (!v || !confirm('Delete this video from the iPad?')) return;
    await idb('readwrite', (o) => { o.delete(IDBKeyRange.bound(v.id + '-', v.id + '-~')); return o.delete(v.id); });
    videos.delete(v.id); save();
    deleted.add(v.id.replace('local-', '')); localStorage.setItem('booth360.station.deleted', JSON.stringify([...deleted]));
    const next = sorted().find((x) => eventKey(x) === currentEvent) || sorted()[0];
    if (next) openEvent(eventKey(next), next, false); else openEvent(null, null, false);
  };
  $('#playerBox').onclick = () => {
    const vid = $('#vid');
    if (vid.paused) { vid.play().catch(() => {}); $('#playerBox').classList.add('playing'); }
    else { vid.pause(); $('#playerBox').classList.remove('playing'); }
  };
  function thumbEl(v) {
    if (v.thumb) { const img = document.createElement('img'); img.alt = ''; thumbUrl(v).then((u) => { img.src = u; }); return img; }
    // Videos from before thumbnails: show the frame at 5/30 s.
    const el = document.createElement('video'); el.muted = true; el.playsInline = true; el.preload = 'metadata';
    localUrl(v.id).then((u) => { if (u) el.src = u + '#t=0.17'; });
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
    ids: haveIds, video: onVideo, extra: onExtra, guestBlob, event: onEvent, cloud: onCloud, status: setConn,
    progress: (f) => { $('#conn').className = 'live'; $('#conn').textContent = 'Receiving video… ' + Math.round(f * 100) + '%'; },
  });

  const first = sorted()[0];
  if (first) openEvent(eventKey(first), first, false);
  if ('wakeLock' in navigator) {
    const lock = () => navigator.wakeLock.request('screen').catch(() => {});
    lock(); document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && lock());
  }
})();
