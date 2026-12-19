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
        localStorage.setItem('booth360.station', JSON.stringify({ topic: c.topic, e: c.e || '', s: c.s || '', t: c.t || '', k: c.k || '' }));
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

  // --- videos ---
  const videos = new Map(); // id -> {c, id, e, at}
  let current = null, lastTouch = 0;
  const cache = JSON.parse(localStorage.getItem('booth360.station.videos') || '[]');
  const today = Date.now() - 24 * 3600e3;
  cache.filter((v) => v.at > today).forEach((v) => videos.set(v.id, v));

  const base = (v) => 'https://res.cloudinary.com/' + v.c + '/video/upload/';
  const shareUrl = (v) => {
    const u = new URL('v.html', location.href); u.hash = ''; u.search = '';
    u.searchParams.set('c', v.c); u.searchParams.set('id', v.id);
    if (v.e) u.searchParams.set('e', v.e);
    return u.href;
  };
  const sorted = () => [...videos.values()].sort((a, b) => b.at - a.at);

  function addVideo(v, live) {
    if (!v || !CLOUD_RE.test(v.c || '') || !ID_RE.test(v.id || '') || String(v.id).includes('..')) return;
    v = { c: v.c, id: v.id, e: String(v.e || '').slice(0, 80), at: Number(v.at) || Date.now() };
    const isNew = !videos.has(v.id);
    videos.set(v.id, v);
    localStorage.setItem('booth360.station.videos', JSON.stringify(sorted().slice(0, 200)));
    renderStrip();
    // A new video takes over the screen, unless a guest is busy typing their email right now.
    const typing = document.activeElement === $('#email') && Date.now() - lastTouch < 20_000;
    if (!current || (isNew && live && !typing) || (!live && v.at > current.at && Date.now() - lastTouch > BACK_TO_LATEST_MS)) select(v, live);
  }

  function drawQR(canvas, text) {
    const qr = qrcode(0, 'M'); qr.addData(text); qr.make();
    const n = qr.getModuleCount(), quiet = 4, cells = n + quiet * 2, px = Math.max(6, Math.floor(720 / cells));
    canvas.width = canvas.height = cells * px;
    const c = canvas.getContext('2d');
    c.fillStyle = '#fff'; c.fillRect(0, 0, canvas.width, canvas.height); c.fillStyle = '#000';
    for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) c.fillRect((k + quiet) * px, (r + quiet) * px, px, px);
  }

  function select(v, fresh) {
    current = v;
    $('#idle').hidden = true; $('#playerBox').hidden = false; $('#panel').hidden = false;
    const vid = $('#vid');
    vid.src = base(v) + v.id + '.mp4';
    vid.play().catch(() => {});
    vid.classList.toggle('fresh', !!fresh);
    if (fresh) setTimeout(() => vid.classList.remove('fresh'), 4000);
    drawQR($('#qr'), shareUrl(v));
    $('#email').value = ''; setMsg('');
    if (v.e) $('#event').textContent = v.e;
    renderStrip();
  }

  function renderStrip() {
    const strip = $('#strip');
    strip.textContent = '';
    for (const v of sorted().slice(0, 40)) {
      const b = document.createElement('button');
      b.type = 'button';
      if (current && current.id === v.id) b.className = 'sel';
      const img = document.createElement('img');
      img.loading = 'lazy'; img.alt = '';
      img.src = base(v) + 'so_2,w_200,h_356,c_fill/' + v.id + '.jpg';
      const t = document.createElement('span'); t.className = 't';
      t.textContent = new Date(v.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
      b.append(img, t);
      b.onclick = () => { lastTouch = Date.now(); select(v, false); };
      strip.appendChild(b);
    }
  }

  // Wander back to the newest video when nobody has touched the screen for a while.
  ['pointerdown', 'keydown'].forEach((ev) => addEventListener(ev, () => { lastTouch = Date.now(); }, true));
  setInterval(() => {
    const latest = sorted()[0];
    if (latest && current && current.id !== latest.id && Date.now() - lastTouch > BACK_TO_LATEST_MS) select(latest, false);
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
    const setConn = (cls, text) => { if (Date.now() < pingUntil) return; $('#conn').className = cls; $('#conn').textContent = text; };
    es.onopen = () => { opened = true; setConn('live', 'Live'); };
    es.onerror = () => setConn('down', 'Reconnecting…');
    es.onmessage = (m) => {
      try {
        const d = JSON.parse(m.data);
        if (d.event !== 'message') return;
        const v = JSON.parse(d.message);
        if (v && v.t === 'booth360-ping' && Date.now() / 1000 - (d.time || 0) < 60) {
          pingUntil = 0; setConn('live ping', 'Connected to the booth phone ✓'); pingUntil = Date.now() + 8000;
          clearTimeout(es.pingT); es.pingT = setTimeout(() => { pingUntil = 0; setConn(es.readyState === 1 ? 'live' : 'down', es.readyState === 1 ? 'Live' : 'Reconnecting…'); }, 8000);
        }
        if (v && v.t === 'booth360') addVideo(v, opened && Date.now() / 1000 - (d.time || 0) < 120);
      } catch (_) { /* ignore anything that isn't ours */ }
    };
  }
  connect();
  const first = sorted()[0];
  if (first) select(first, false);
  if ('wakeLock' in navigator) {
    const lock = () => navigator.wakeLock.request('screen').catch(() => {});
    lock(); document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && lock());
  }
})();
