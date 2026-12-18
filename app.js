'use strict';
/* Booth360: auto-record on spin, with an image frame burned into the video.
 * The camera is drawn into a 1080x1920 canvas together with the frame image,
 * and the canvas itself is recorded, so the frame is part of the saved file. */

const W = 1080, H = 1920, FPS = 30;
const $ = (s) => document.querySelector(s);
const cam = $('#cam'), stage = $('#stage'), ctx = stage.getContext('2d');

const DEFAULTS = { camera: 'environment', audio: true, start: 30, stop: 15, mode: 'spin', max: 20, after: 'rearm',
  frameFit: 'stretch', frameOpacity: 100 };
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
    startRecording();
  } else if (s.phase === 'recording') {
    const el = (now - s.recStart) / 1000;
    if (el >= settings.max) stopRecording();
    else if (settings.mode === 'spin' && el > 1.5 && below && now - s.belowSince >= STOP_HOLD_MS) stopRecording();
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
function startRecording() {
  if (s.phase === 'recording') return;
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
  const v = { id: Date.now(), created: new Date().toISOString(), type, blob, dur };
  try { await videoPut(v); } catch (err) { toast('Could not save video: ' + err.message, 4000); }
  s.lastVideo = v;
  refreshCount();
  if (settings.after === 'preview') showPreview(v);
  else toast('Saved ✓ video #' + (await videosAll()).length);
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
}
function closePreview() {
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
  for (const v of vids) {
    const el = document.createElement('div'); el.className = 'item';
    el.innerHTML = `<video playsinline muted preload="metadata"></video>
      <div class="meta">${new Date(v.created).toLocaleTimeString()} · ${Math.round(v.dur || 0)}s</div>
      <div class="acts"><button data-a="share">Share</button><button data-a="del">Delete</button></div>`;
    const vid = el.querySelector('video');
    vid.src = URL.createObjectURL(v.blob) + '#t=0.1';
    vid.onclick = () => (vid.paused ? vid.play() : vid.pause());
    el.querySelector('[data-a=share]').onclick = () => shareVideo(v);
    el.querySelector('[data-a=del]').onclick = async () => {
      if (!confirm('Delete this video?')) return;
      await videoDel(v.id); renderGallery(); refreshCount();
    };
    g.appendChild(el);
  }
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
document.querySelectorAll('.sheet .close').forEach((b) => (b.onclick = () => (b.closest('.sheet').hidden = true)));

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
}
async function onSettingChange(key) {
  if ((key === 'camera' || key === 'audio') && s.stream && s.phase !== 'recording') {
    try { await startCamera(); } catch (e) { toast('Camera error: ' + e.message, 4000); }
  }
  if (key === 'frameFit') loadFrameBlob(await kvGet('frame'));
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
  else startRecording();
};
$('#btnFrame').onclick = () => openSheet('sheetFrame');
$('#btnSettings').onclick = () => openSheet('sheetSettings');
$('#btnGallery').onclick = () => openSheet('sheetGallery');
$('#frameFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try { await loadFrameBlob(f); await kvSet('frame', f); toast('Frame added'); }
  catch (err) { toast('Could not read that image: ' + err.message, 4000); }
  e.target.value = '';
};
$('#frameRemove').onclick = async () => { await kvDel('frame'); s.frame = null; $('#frameWarn').textContent = ''; toast('Frame removed'); };
$('#pvShare').onclick = () => s.lastVideo && shareVideo(s.lastVideo);
$('#pvNext').onclick = closePreview;

(async function init() {
  bindSettings();
  setPhase('idle');
  try { await loadFrameBlob(await kvGet('frame')); } catch (_) {}
  refreshCount();
  requestAnimationFrame(render);
  setInterval(tick, 100);
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
