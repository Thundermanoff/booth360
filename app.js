'use strict';
/* Booth360: auto-record on spin, with an image frame burned into the video.
 * The camera is drawn into a 1080x1920 canvas together with the frame image,
 * and the canvas itself is recorded, so the frame is part of the saved file. */

const W = 1080, H = 1920, FPS = 30;
const $ = (s) => document.querySelector(s);
const cam = $('#cam'), stage = $('#stage'), ctx = stage.getContext('2d');

const DEFAULTS = { camera: 'environment', audio: true, start: 30, stop: 15, mode: 'spin', max: 20, after: 'rearm',
  frameFit: 'stretch', frameOpacity: 100,
  eventName: '', cloudName: '', uploadPreset: '', ejsService: '', ejsTemplate: '', ejsKey: '', stationTopic: '',
  eventId: '', eventStarted: 0 };
const START_HOLD_MS = 400;   // spin must stay above "start" this long to trigger
const STOP_HOLD_MS = 1000;   // spin must stay below "stop" this long to end
const REARM_QUIET_MS = 1500; // arm must be still this long before re-arming

let settings = { ...DEFAULTS, ...JSON.parse(localStorage.getItem('booth360.settings') || '{}') };
const saveSettings = () => localStorage.setItem('booth360.settings', JSON.stringify(settings));

const s = {
  phase: 'idle',          // idle | armed | recording | cooldown | preview
  stream: null, audioTrack: null,
  frame: null,            // ImageBitmap/HTMLImageElement
  rate: 0,                // smoothed rotation speed, deg/s
  aboveSince: 0, belowSince: 0,
  recorder: null, chunks: [], recStart: 0, recMime: '',
  wakeLock: null, lastVideo: null,
  shareTargets: { preview: null, sheet: null }, // video ids whose share panel is on screen
};

/* ---------- storage (IndexedDB) ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('booth360', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('kv'); r.result.createObjectStore('videos', { keyPath: 'id' }); };
  r.onsuccess = () => res(r.result);
  r.onerror = () => rej(r.error);
});
async function store(name, mode, fn) {
  const db = await dbp;
  return new Promise((res, rej) => {
    const t = db.transaction(name, mode), req = fn(t.objectStore(name));
    t.oncomplete = () => res(req && req.result);
    t.onerror = () => rej(t.error);
  });
}
const kvGet = (k) => store('kv', 'readonly', (o) => o.get(k));
const kvSet = (k, v) => store('kv', 'readwrite', (o) => o.put(v, k));
const kvDel = (k) => store('kv', 'readwrite', (o) => o.delete(k));
const videosAll = () => store('videos', 'readonly', (o) => o.getAll());
const videoPut = (v) => store('videos', 'readwrite', (o) => o.put(v));
const videoDel = (id) => store('videos', 'readwrite', (o) => o.delete(id));
const videoGet = (id) => store('videos', 'readonly', (o) => o.get(id));
// Read-modify-write in one transaction, so the uploader and the email form never overwrite each other.
function patchVideo(id, fn) {
  return dbp.then((db) => new Promise((res, rej) => {
    const t = db.transaction('videos', 'readwrite'), o = t.objectStore('videos'); let rec;
    const g = o.get(id);
    g.onsuccess = () => { rec = g.result; if (rec) { fn(rec); o.put(rec); } };
    t.oncomplete = () => { if (rec) onVideoChanged(rec); res(rec); };
    t.onerror = () => rej(t.error);
  }));
}

/* ---------- UI helpers ---------- */
function toast(msg, ms = 2200) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms);
}
function setPhase(p) {
  s.phase = p;
  const st = $('#status');
  st.className = 'pill ' + ({ armed: 'armed', recording: 'rec', cooldown: 'cool' }[p] || '');
  st.textContent = { idle: 'Idle', armed: 'Waiting for spin…', recording: 'REC', cooldown: 'Waiting for arm to stop…', preview: 'Preview' }[p];
  $('#btnArm').textContent = p === 'idle' ? 'Arm' : 'Disarm';
  $('#btnArm').classList.toggle('on', p !== 'idle');
  $('#btnRec').classList.toggle('on', p === 'recording');
  $('#btnRec').textContent = p === 'recording' ? '■ Stop' : '● Rec';
}
function updateMeter() {
  const max = 180, pct = Math.min(100, (s.rate / max) * 100);
  $('#meterFill').style.width = pct + '%';
  $('#meterFill').style.background = s.rate >= settings.start ? '#29c46b' : '#2d9cff';
  $('#meterStart').style.left = Math.min(100, (settings.start / max) * 100) + '%';
  $('#meterVal').textContent = Math.round(s.rate) + '°/s';
  if (s.phase === 'recording') {
    const sec = Math.floor((performance.now() - s.recStart) / 1000);
    $('#status').textContent = 'REC ' + String(Math.floor(sec / 60)).padStart(2, '0') + ':' + String(sec % 60).padStart(2, '0');
  }
}

/* ---------- camera ---------- */
async function startCamera() {
  if (s.stream) s.stream.getTracks().forEach((t) => t.stop());
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: settings.camera, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: FPS } },
    audio: settings.audio ? { echoCancellation: false, noiseSuppression: false } : false,
  });
  s.stream = stream;
  s.audioTrack = stream.getAudioTracks()[0] || null;
  cam.srcObject = stream;
  await cam.play().catch(() => {});
}

/* ---------- render loop: camera + frame -> canvas ---------- */
function drawFrameImage() {
  const f = s.frame; if (!f) return;
  ctx.globalAlpha = settings.frameOpacity / 100;
  const fw = f.width, fh = f.height;
  if (settings.frameFit === 'stretch') {
    ctx.drawImage(f, 0, 0, W, H);
  } else {
    const sc = Math.min(W / fw, (settings.frameFit === 'contain' ? H : H * 0.35) / fh);
    const dw = fw * sc, dh = fh * sc, dx = (W - dw) / 2;
    const dy = settings.frameFit === 'top' ? 0 : settings.frameFit === 'bottom' ? H - dh : (H - dh) / 2;
    ctx.drawImage(f, dx, dy, dw, dh);
  }
  ctx.globalAlpha = 1;
}
function render() {
  const vw = cam.videoWidth, vh = cam.videoHeight;
  if (vw && vh) {
    const sc = Math.max(W / vw, H / vh), dw = vw * sc, dh = vh * sc; // cover
    const mirror = settings.camera === 'user';
    if (mirror) { ctx.save(); ctx.translate(W, 0); ctx.scale(-1, 1); }
    ctx.drawImage(cam, (W - dw) / 2, (H - dh) / 2, dw, dh);
    if (mirror) ctx.restore();
  } else {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  }
  drawFrameImage();
  requestAnimationFrame(render);
}

/* ---------- frame overlay ---------- */
async function loadFrameBlob(blob) {
  if (!blob) { s.frame = null; return; }
  s.frame = await createImageBitmap(blob);
  // warn if the image has no transparency (it would hide the video)
  const c = document.createElement('canvas'), w = 64, h = Math.max(1, Math.round(64 * s.frame.height / s.frame.width));
  c.width = w; c.height = h;
  const cx = c.getContext('2d'); cx.drawImage(s.frame, 0, 0, w, h);
  const d = cx.getImageData(0, 0, w, h).data;
  let clear = 0; for (let i = 3; i < d.length; i += 4) if (d[i] < 250) clear++;
  const pctClear = clear / (w * h);
  $('#frameWarn').textContent = pctClear < 0.05 && settings.frameFit !== 'top' && settings.frameFit !== 'bottom'
    ? 'This image has no transparent area, so it will cover the video. Use a PNG with a see-through middle, or choose Top/Bottom banner.'
    : '';
}

/* ---------- motion detection ---------- */
async function requestMotion() {
  if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
    const r = await DeviceMotionEvent.requestPermission();
    if (r !== 'granted') throw new Error('Motion permission denied. Re-open the app and allow Motion & Orientation.');
  }
  window.addEventListener('devicemotion', onMotion);
}
function onMotion(e) {
  const r = e.rotationRate; if (!r) return;
  const mag = Math.hypot(r.alpha || 0, r.beta || 0, r.gamma || 0); // deg/s on any axis
  s.rate = s.rate * 0.7 + mag * 0.3;
}
// Exposed so the app can be tested without a real gyroscope.
window.__booth = { setRate: (v) => { s.rate = v; }, state: s };

function tick() {
  const now = performance.now();
  const above = s.rate >= settings.start, below = s.rate < settings.stop;
  s.aboveSince = above ? (s.aboveSince || now) : 0;
  s.belowSince = below ? (s.belowSince || now) : 0;

  if (s.phase === 'armed' && above && now - s.aboveSince >= START_HOLD_MS) {
    startRecording(false);
  } else if (s.phase === 'recording') {
    const el = (now - s.recStart) / 1000;
    if (el >= settings.max) stopRecording();
    else if (settings.mode === 'spin' && !s.manual && el > 1.5 && below && now - s.belowSince >= STOP_HOLD_MS) stopRecording();
  } else if (s.phase === 'cooldown' && below && now - s.belowSince >= REARM_QUIET_MS) {
    setPhase('armed');
  }
  updateMeter();
}

/* ---------- recording ---------- */
function pickMime() {
  const opts = ['video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  return opts.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
function startRecording(manual) {
  if (s.phase === 'recording') return;
  s.manual = !!manual; // manual recordings run until Stop (or the time limit), not until the arm stops
  const out = stage.captureStream(FPS);
  if (s.audioTrack) out.addTrack(s.audioTrack);
  s.recMime = pickMime();
  s.chunks = [];
  s.recorder = new MediaRecorder(out, { ...(s.recMime && { mimeType: s.recMime }), videoBitsPerSecond: 8_000_000 });
  s.recorder.ondataavailable = (e) => e.data && e.data.size && s.chunks.push(e.data);
  s.recorder.onstop = finishRecording;
  s.recorder.start(1000);
  s.recStart = performance.now();
  setPhase('recording');
  if (navigator.vibrate) navigator.vibrate(80);
}
function stopRecording() {
  if (s.phase !== 'recording') return;
  setPhase('cooldown'); // until the arm stops; changed again in finishRecording if previewing
  s.recorder.stop();
}
async function finishRecording() {
  const type = (s.recorder.mimeType || s.recMime || 'video/mp4').split(';')[0];
  const blob = new Blob(s.chunks, { type });
  const dur = (performance.now() - s.recStart) / 1000;
  ensureEvent();
  const v = { id: Date.now(), created: new Date().toISOString(), type, blob, dur, event: settings.eventName,
    eventId: settings.eventId, eventStarted: settings.eventStarted,
    upload: 'pending', tries: 0, emails: [] };
  try { await videoPut(v); } catch (err) { toast('Could not save video: ' + err.message, 4000); }
  s.lastVideo = v;
  refreshCount();
  if (settings.after === 'preview') showPreview(v);
  else toast('Saved ✓ video #' + (await videosAll()).length + (uploadReady() ? '. Uploading…'
    : settings.stationTopic ? '. Sending to the iPad…' : '. Pair the iPad in ⚙︎ → Share station to see it there.'),
    uploadReady() || settings.stationTopic ? 2200 : 6000);
  processQueue();
}

function ext(type) { return type.includes('mp4') ? 'mp4' : 'webm'; }
async function shareVideo(v) {
  const file = new File([v.blob], `booth360-${v.id}.${ext(v.type)}`, { type: v.type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Booth360 video' }); } catch (_) { /* cancelled */ }
  } else {
    const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  }
}

function showPreview(v) {
  setPhase('preview');
  const pv = $('#previewVideo');
  if (pv.src) URL.revokeObjectURL(pv.src);
  pv.src = URL.createObjectURL(v.blob);
  $('#preview').hidden = false;
  pv.play().catch(() => {});
  s.shareTargets.preview = v.id;
  renderShare($('#previewShare'), v.id);
}
function closePreview() {
  s.shareTargets.preview = null;
  $('#preview').hidden = true;
  $('#previewVideo').pause();
  setPhase('cooldown');
}

/* ---------- gallery ---------- */
async function refreshCount() {
  const n = (await videosAll()).length;
  $('#count').textContent = n ? `(${n})` : '';
}
async function renderGallery() {
  const g = $('#gallery');
  g.querySelectorAll('video').forEach((el) => URL.revokeObjectURL(el.src));
  g.innerHTML = '';
  const vids = (await videosAll()).sort((a, b) => b.id - a.id);
  if (!vids.length) { g.innerHTML = '<p class="hint">No videos yet.</p>'; return; }
  let lastGroup = null;
  for (const v of vids) {
    const group = v.eventId || 'old:' + (v.event || '') + ':' + new Date(v.id).toDateString();
    if (group !== lastGroup) {
      lastGroup = group;
      const n = vids.filter((x) => (x.eventId || 'old:' + (x.event || '') + ':' + new Date(x.id).toDateString()) === group).length;
      const h = document.createElement('div'); h.className = 'evgroup';
      const b = document.createElement('b'); b.textContent = v.event || 'No event name';
      const sp = document.createElement('span');
      sp.textContent = fmtWhen(v.eventStarted || v.id) + ' · ' + n + (n === 1 ? ' video' : ' videos');
      h.append(b, sp); g.appendChild(h);
    }
    const el = document.createElement('div'); el.className = 'item'; el.dataset.id = v.id;
    el.innerHTML = `<video playsinline muted preload="metadata"></video>
      <div class="meta">${new Date(v.created).toLocaleTimeString()} · ${Math.round(v.dur || 0)}s <span class="badge"></span></div>
      <div class="acts"><button data-a="share">QR / Email</button><button data-a="del">Delete</button></div>`;
    el.querySelector('.badge').textContent = badgeText(v);
    const vid = el.querySelector('video');
    vid.src = URL.createObjectURL(v.blob) + '#t=0.1';
    vid.onclick = () => (vid.paused ? vid.play() : vid.pause());
    el.querySelector('[data-a=share]').onclick = () => openShareSheet(v.id);
    el.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Delete this video?')) return;
      await videoDel(v.id); renderGallery(); refreshCount();
    };
    g.appendChild(el);
  }
}

/* ---------- events: each event (subject + start time) is its own folder ---------- */
const fmtWhen = (ms) => new Date(ms).toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
function makeEventId(name, ms) {
  const d = new Date(ms), p = (n) => String(n).padStart(2, '0');
  const slug = String(name).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'event';
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}_${slug}`;
}
function startEvent(name) {
  if (name === settings.eventName && Date.now() - settings.eventStarted < 3000) return; // typing + button = one event
  settings.eventName = name;
  settings.eventStarted = Date.now();
  settings.eventId = makeEventId(name, settings.eventStarted);
  saveSettings(); showEvent();
  $('#set_eventName').value = name;
  toast('New event started: ' + name);
  announceEvent();
}
// Older setups have an event name but no event folder yet: give them one.
function ensureEvent() {
  if (!settings.eventId) {
    settings.eventStarted = settings.eventStarted || Date.now();
    settings.eventId = makeEventId(settings.eventName || 'event', settings.eventStarted);
    saveSettings(); showEvent();
  }
}
function showEvent() {
  const el = $('#eventNow'); if (!el) return;
  el.textContent = settings.eventId ? `Current event: ${settings.eventName || 'Event'} · started ${fmtWhen(settings.eventStarted)}` : 'No event started yet.';
}
async function announceEvent() { // lets the iPad open the new (empty) event folder right away
  if (!settings.stationTopic) return;
  try {
    await fetch('https://ntfy.sh/' + encodeURIComponent(settings.stationTopic), { method: 'POST',
      body: JSON.stringify({ t: 'booth360-event', ev: settings.eventId, e: settings.eventName, es: settings.eventStarted }) });
  } catch (_) { /* the iPad will see the event with its first video */ }
}

/* ---------- sharing: upload to Cloudinary, QR code, email via EmailJS ----------
 * Every recording is queued for upload. Guests can type their email right away,
 * even offline: the email is queued and sent as soon as the video is online. */
const MAX_TRIES = 5;
const uploadReady = () => !!(settings.cloudName && settings.uploadPreset);
const emailReady = () => !!(settings.ejsService && settings.ejsTemplate && settings.ejsKey);
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const tagify = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

function shareUrl(v) {
  const u = new URL('v.html', location.href);
  u.search = '';
  u.searchParams.set('c', v.cloud);
  u.searchParams.set('id', v.publicId);
  if (v.event) u.searchParams.set('e', v.event);
  return u.href;
}
function badgeText(v) {
  if (v.publicId) return '☁︎ online';
  if (v.stationSent) return '✓ on iPad';
  if (!uploadReady()) return settings.stationTopic ? (v.directError ? '⚠︎ not on iPad yet' : '… sending to iPad') : '';
  if (v.upload === 'uploading') return '↑ uploading';
  if (v.upload === 'error') return '⚠︎ upload failed';
  return uploadReady() ? '… waiting to upload' : '';
}

let queueBusy = false;
async function processQueue() {
  if (queueBusy || navigator.onLine === false) return;
  queueBusy = true;
  try {
    const vids = (await videosAll()).sort((a, b) => a.id - b.id);
    for (const v of vids) {
      if (s.phase === 'recording') break; // keep the phone's full power for recording
      if (!v.publicId && uploadReady() && (v.tries || 0) < MAX_TRIES) await uploadVideo(v);
      // No cloud account: send the video straight to the paired iPad instead.
      if (!uploadReady() && settings.stationTopic && !v.stationSent && !v.publicId) await sendDirect(v);
      const fresh = await videoGet(v.id);
      if (fresh && fresh.publicId && settings.stationTopic && !fresh.stationSent && fresh.id > Date.now() - 12 * 3600e3) {
        await publishToStation(fresh);
      }
      if (fresh && fresh.publicId && emailReady() && (fresh.emails || []).some((e) => !e.sent && (e.tries || 0) < MAX_TRIES)) {
        await sendEmails(fresh);
      }
    }
  } catch (e) {
    console.warn('share queue', e);
  } finally {
    queueBusy = false;
  }
}

async function uploadVideo(v) {
  await patchVideo(v.id, (r) => { r.upload = 'uploading'; });
  const fd = new FormData();
  fd.append('file', v.blob, `booth360-${v.id}.${ext(v.type)}`);
  fd.append('upload_preset', settings.uploadPreset);
  fd.append('tags', ['booth360', v.eventId ? 'ev_' + v.eventId : tagify(v.event || '')].filter(Boolean).join(','));
  if (v.eventId) {
    // One Cloudinary folder per event, named "date_time_subject", e.g. booth360/2026-12-19_1402_breakfast
    fd.append('folder', 'booth360/' + v.eventId);
    const clean = (x) => String(x || '').replace(/[|=]/g, ' ').slice(0, 80);
    fd.append('context', `event=${clean(v.event)}|eventId=${v.eventId}|started=${v.eventStarted || ''}`);
  }
  let result = {};
  try {
    const r = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(settings.cloudName)}/video/upload`, { method: 'POST', body: fd });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.public_id) throw new Error((j.error && j.error.message) || 'HTTP ' + r.status);
    result = { upload: 'done', publicId: j.public_id, cloud: settings.cloudName, uploadError: '' };
  } catch (e) {
    result = { upload: 'error', uploadError: e.message };
    toast('Upload failed: ' + e.message, 6000);
  }
  await patchVideo(v.id, (r) => { Object.assign(r, result); if (result.upload === 'error') r.tries = (r.tries || 0) + 1; });
}

async function sendEmails(v) {
  const url = shareUrl(v);
  for (const e of v.emails.filter((x) => !x.sent && (x.tries || 0) < MAX_TRIES)) {
    let ok = false, err = '';
    try {
      const r = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          service_id: settings.ejsService, template_id: settings.ejsTemplate, user_id: settings.ejsKey,
          template_params: { to_email: e.to, video_url: url, event_name: v.event || settings.eventName || 'our 360 booth' },
        }),
      });
      if (!r.ok) throw new Error((await r.text().catch(() => '')) || 'HTTP ' + r.status);
      ok = true;
    } catch (x) { err = x.message; }
    await patchVideo(v.id, (r) => {
      const m = r.emails.find((y) => y.to === e.to);
      if (!m) return;
      if (ok) { m.sent = true; m.error = ''; } else { m.error = err; m.tries = (m.tries || 0) + 1; }
    });
  }
}

/* ---------- direct to iPad (no cloud account) ---------- */
async function sendDirect(v) {
  const meta = { id: v.id, e: v.event || '', at: v.id, ev: v.eventId || '', es: v.eventStarted || 0 };
  try {
    const how = await Direct.send(settings.stationTopic, v.blob, meta);
    await patchVideo(v.id, (r) => { r.stationSent = true; r.directError = ''; });
    toast('Sent to the iPad ✓' + (how === 'relay' ? ' (via relay)' : ''));
  } catch (e) {
    const first = !v.directError;
    await patchVideo(v.id, (r) => { r.directError = e.message; });
    if (first) toast('Couldn’t reach the iPad (' + e.message + '). Will keep trying.', 6000);
  }
}

/* ---------- share station (iPad) ----------
 * The phone announces each uploaded video on a private ntfy.sh topic; the paired iPad listens.
 * The message holds only the public download link details, never the video or any email. */
async function publishToStation(v) {
  try {
    const r = await fetch('https://ntfy.sh/' + encodeURIComponent(settings.stationTopic), {
      method: 'POST',
      body: JSON.stringify({ t: 'booth360', c: v.cloud, id: v.publicId, e: v.event || '', at: v.id, ev: v.eventId || '', es: v.eventStarted || 0 }),
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await patchVideo(v.id, (r2) => { r2.stationSent = true; });
    toast('Uploaded ✓ and sent to the iPad');
  } catch (e) {
    console.warn('station publish failed, will retry', e);
    toast('Uploaded, but couldn’t reach the iPad (' + e.message + '). Will retry.', 6000);
  }
}
function newStationTopic() {
  const a = new Uint8Array(15); crypto.getRandomValues(a);
  settings.stationTopic = 'booth360-' + Array.from(a, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 24);
  saveSettings();
}
function stationCfg() {
  if (!settings.stationTopic) newStationTopic();
  return { topic: settings.stationTopic, c: settings.cloudName, e: settings.eventName, s: settings.ejsService, t: settings.ejsTemplate, k: settings.ejsKey };
}
function stationLink() {
  const cfg = stationCfg();
  const b64 = btoa(unescape(encodeURIComponent(JSON.stringify(cfg)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const u = new URL('station.html', location.href); u.search = ''; u.hash = 'p=' + b64;
  return u.href;
}
function openStationSheet() {
  openSheet('sheetStation');
  const url = stationLink();
  drawQR($('#stationQR'), url);
  $('#stationLink').href = url; $('#stationLink').textContent = url;
  $('#stationWarn').textContent = '';
  processQueue();
}

async function addEmail(id, to) {
  to = to.trim().toLowerCase();
  if (!validEmail(to)) { toast('That email address doesn’t look right'); return false; }
  await patchVideo(id, (r) => {
    r.emails = r.emails || [];
    const m = r.emails.find((y) => y.to === to);
    if (m) { m.sent = false; m.tries = 0; m.error = ''; } // re-send
    else r.emails.push({ to, sent: false, tries: 0 });
  });
  processQueue();
  return true;
}

async function retryAll() {
  for (const v of await videosAll()) {
    if (v.publicId && !(v.emails || []).some((e) => !e.sent)) continue;
    await patchVideo(v.id, (r) => { r.tries = 0; (r.emails || []).forEach((e) => { if (!e.sent) e.tries = 0; }); });
  }
  processQueue();
}

function drawQR(canvas, text) {
  const qr = qrcode(0, 'M');
  qr.addData(text); qr.make();
  const n = qr.getModuleCount(), quiet = 4, cells = n + quiet * 2, px = Math.max(4, Math.floor(600 / cells));
  canvas.width = canvas.height = cells * px;
  const c = canvas.getContext('2d');
  c.fillStyle = '#fff'; c.fillRect(0, 0, canvas.width, canvas.height);
  c.fillStyle = '#000';
  for (let r = 0; r < n; r++) for (let k = 0; k < n; k++) if (qr.isDark(r, k)) c.fillRect((k + quiet) * px, (r + quiet) * px, px, px);
}

// One share panel (QR + email) used by both the preview screen and the gallery sheet.
async function renderShare(box, id) {
  const v = await videoGet(id);
  if (!v) { box.innerHTML = '<p class="hint">Video not found.</p>'; return; }
  if (!box.dataset.built || box.dataset.id !== String(id)) {
    box.dataset.built = '1'; box.dataset.id = id;
    box.innerHTML = `
      <div class="qrwrap"><canvas class="qr" hidden></canvas><p class="qrstatus"></p></div>
      <a class="sharelink" target="_blank" rel="noopener" hidden></a>
      <form class="emailform">
        <input type="email" inputmode="email" autocomplete="off" autocapitalize="off" placeholder="Guest email" required>
        <button class="primary" type="submit">Send</button>
      </form>
      <ul class="emails"></ul>
      <div class="shareacts"><button type="button" class="ctl" data-a="save">Save to this phone</button>
        <button type="button" class="ctl" data-a="retry" hidden>Retry upload</button></div>`;
    box.querySelector('.emailform').onsubmit = async (e) => {
      e.preventDefault();
      const inp = e.target.querySelector('input');
      if (await addEmail(id, inp.value)) { inp.value = ''; inp.blur(); toast('Email queued ✓'); }
    };
    box.querySelector('[data-a=save]').onclick = async () => shareVideo(await videoGet(id));
    box.querySelector('[data-a=retry]').onclick = async () => {
      await patchVideo(id, (r) => { r.tries = 0; r.upload = 'pending'; }); processQueue();
    };
  }
  const qrc = box.querySelector('.qr'), st = box.querySelector('.qrstatus'), link = box.querySelector('.sharelink');
  if (v.publicId) {
    const url = shareUrl(v);
    if (qrc.dataset.url !== url) { drawQR(qrc, url); qrc.dataset.url = url; }
    qrc.hidden = false; link.hidden = false; link.href = url; link.textContent = url;
    st.textContent = 'Scan to download the video';
  } else {
    qrc.hidden = true; link.hidden = true;
    st.textContent = !uploadReady() ? 'QR code needs sharing set up: ⚙︎ → Sharing.'
      : v.upload === 'error' ? 'Upload failed: ' + (v.uploadError || 'unknown error') + (v.tries >= MAX_TRIES ? '' : ' (will retry)')
      : navigator.onLine === false ? 'Offline: will upload when the internet is back.'
      : 'Uploading… the QR code appears when it’s online.';
  }
  box.querySelector('[data-a=retry]').hidden = !(v.upload === 'error' && !v.publicId);
  box.querySelector('.emailform button').textContent = emailReady() ? 'Send' : 'Save email';
  const ul = box.querySelector('.emails');
  ul.innerHTML = '';
  for (const e of v.emails || []) {
    const li = document.createElement('li');
    li.textContent = e.to + ' · ' + (e.sent ? 'sent ✓' : e.error ? (e.tries >= MAX_TRIES ? 'failed: ' : 'retrying: ') + e.error.slice(0, 80)
      : !emailReady() ? 'saved (email not set up)' : v.publicId ? 'sending…' : 'sends after upload');
    ul.appendChild(li);
  }
}

function onVideoChanged(v) {
  if (s.shareTargets.preview === v.id) renderShare($('#previewShare'), v.id);
  if (s.shareTargets.sheet === v.id && !$('#sheetShare').hidden) renderShare($('#shareBox'), v.id);
  const b = document.querySelector(`#gallery .item[data-id="${v.id}"] .badge`);
  if (b) b.textContent = badgeText(v);
}
function openShareSheet(id) {
  openSheet('sheetShare');
  s.shareTargets.sheet = id;
  renderShare($('#shareBox'), id);
}

/* ---------- wake lock ---------- */
async function keepAwake() {
  try { if ('wakeLock' in navigator && !s.wakeLock) { s.wakeLock = await navigator.wakeLock.request('screen'); s.wakeLock.onrelease = () => (s.wakeLock = null); } } catch (_) {}
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && s.phase !== 'idle') keepAwake(); });

/* ---------- sheets ---------- */
function openSheet(id) {
  document.querySelectorAll('.sheet').forEach((el) => (el.hidden = el.id !== id));
  if (id === 'sheetGallery') renderGallery();
}
document.querySelectorAll('.sheet .close').forEach((b) => (b.onclick = () => {
  const sh = b.closest('.sheet'); sh.hidden = true;
  if (sh.id === 'sheetShare') { s.shareTargets.sheet = null; openSheet('sheetGallery'); }
}));

/* ---------- settings UI ---------- */
function bindSettings() {
  const bind = (sel, key, parse = (x) => x, label) => {
    const el = $(sel);
    el.value = typeof settings[key] === 'boolean' ? (settings[key] ? '1' : '0') : settings[key];
    const show = () => label && ($(label.id).textContent = label.fmt(settings[key]));
    show();
    el.addEventListener('input', () => { settings[key] = parse(el.value); saveSettings(); show(); onSettingChange(key); });
  };
  bind('#setCamera', 'camera');
  bind('#setAudio', 'audio', (v) => v === '1');
  bind('#setStart', 'start', Number, { id: '#vStart', fmt: (v) => v + '°/s' });
  bind('#setStop', 'stop', Number, { id: '#vStop', fmt: (v) => v + '°/s' });
  bind('#setMode', 'mode');
  bind('#setMax', 'max', Number, { id: '#vMax', fmt: (v) => v + ' s' });
  bind('#setAfter', 'after');
  bind('#frameFit', 'frameFit');
  bind('#frameOpacity', 'frameOpacity', Number);
  ['cloudName', 'uploadPreset', 'ejsService', 'ejsTemplate', 'ejsKey'].forEach((k) => bind('#set_' + k, k, (x) => x.trim()));
  // Event: typing a new subject (or tapping "Start new event") opens a new event folder.
  $('#set_eventName').value = settings.eventName;
  $('#set_eventName').addEventListener('change', () => {
    const name = $('#set_eventName').value.trim();
    if (name && name !== settings.eventName) startEvent(name);
  });
  $('#btnNewEvent').onclick = () => startEvent($('#set_eventName').value.trim() || settings.eventName || 'Event');
  showEvent();
}
async function onSettingChange(key) {
  if ((key === 'camera' || key === 'audio') && s.stream && s.phase !== 'recording') {
    try { await startCamera(); } catch (e) { toast('Camera error: ' + e.message, 4000); }
  }
  if (key === 'frameFit') loadFrameBlob(await kvGet('frame'));
  if (['cloudName', 'uploadPreset', 'ejsService', 'ejsTemplate', 'ejsKey'].includes(key)) {
    clearTimeout(onSettingChange.t); onSettingChange.t = setTimeout(retryAll, 1500);
  }
}

/* ---------- wiring ---------- */
$('#btnStart').onclick = async () => {
  $('#splashErr').textContent = '';
  try {
    await requestMotion().catch((e) => { toast(e.message, 5000); }); // camera still works without motion
    await startCamera();
    $('#splash').hidden = true;
    keepAwake();
  } catch (e) {
    $('#splashErr').textContent = 'Camera error: ' + e.message + '. On iPhone use Safari over https, and allow camera access.';
  }
};
$('#btnArm').onclick = () => {
  if (s.phase === 'idle') { setPhase(s.rate < settings.stop ? 'armed' : 'cooldown'); keepAwake(); toast('Armed: spin the arm to record'); }
  else { if (s.phase === 'recording') stopRecording(); $('#preview').hidden = true; setPhase('idle'); }
};
$('#btnRec').onclick = () => {
  if (s.phase === 'recording') stopRecording();
  else startRecording(true);
};
$('#btnFrame').onclick = () => openSheet('sheetFrame');
$('#btnSettings').onclick = () => openSheet('sheetSettings');
$('#btnPairStation').onclick = openStationSheet;
$('#btnTestStation').onclick = async () => {
  try {
    const r = await fetch('https://ntfy.sh/' + encodeURIComponent(stationCfg().topic), {
      method: 'POST', body: JSON.stringify({ t: 'booth360-ping', at: Date.now() }) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    toast('Test sent: the iPad should show “Connected to the booth phone ✓”. If it doesn’t, pair again with the code.', 6000);
  } catch (e) { toast('This phone can’t reach the relay: ' + e.message, 6000); }
};
$('#pairForm').onsubmit = async (e) => {
  e.preventDefault();
  const code = $('#pairCodeInput').value.replace(/\D/g, '');
  if (code.length !== 6) { toast('Type the 6-digit code shown on the iPad'); return; }
  try {
    const r = await fetch('https://ntfy.sh/booth360-pair-' + code, { method: 'POST', body: JSON.stringify(stationCfg()) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    $('#pairCodeInput').value = ''; $('#pairCodeInput').blur();
    toast('Sent ✓ The iPad should switch to the station screen now.', 4000);
  } catch (err) { toast('Couldn’t reach the iPad: ' + err.message, 4000); }
};
$('#btnNewStation').onclick = () => {
  if (!confirm('Make a new pairing code? Any iPad paired before will stop getting videos until it scans the new code.')) return;
  newStationTopic(); openStationSheet();
};
$('#btnGallery').onclick = () => openSheet('sheetGallery');
$('#frameFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try { await loadFrameBlob(f); await kvSet('frame', f); toast('Frame added'); }
  catch (err) { toast('Could not read that image: ' + err.message, 4000); }
  e.target.value = '';
};
$('#frameRemove').onclick = async () => { await kvDel('frame'); s.frame = null; $('#frameWarn').textContent = ''; toast('Frame removed'); };
$('#pvNext').onclick = closePreview;

(async function init() {
  // iPads are meant to be the share station, not the camera: offer that first.
  const isIPad = /iPad/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIPad) { $('#ipadChoice').hidden = false; $('#btnStart').className = 'ctl'; }
  bindSettings();
  setPhase('idle');
  try { await loadFrameBlob(await kvGet('frame')); } catch (_) {}
  refreshCount();
  requestAnimationFrame(render);
  setInterval(tick, 100);
  setInterval(processQueue, 20_000);
  window.addEventListener('online', processQueue);
  processQueue();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
