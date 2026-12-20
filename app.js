'use strict';
/* Booth360: auto-record on spin, with an image frame burned into the video.
 * The camera is drawn into a 1080x1920 canvas together with the frame image,
 * and the canvas itself is recorded, so the frame is part of the saved file. */

const W = 1080, H = 1920, FPS = 30;
const $ = (s) => document.querySelector(s);
const cam = $('#cam'), stage = $('#stage'), ctx = stage.getContext('2d');
ctx.imageSmoothingQuality = 'high';
const VIDEO_BPS = 16_000_000; // about what the iPhone Camera app uses for 1080p

const DEFAULTS = { camera: 'environment', lens: 'wide', audio: true, start: 30, stop: 15, mode: 'spin', max: 20, after: 'rearm', stab: 'normal', photoGap: 1,
  frameFit: 'stretch', frameOpacity: 100,
  eventName: '', cloudName: '', uploadPreset: '', ejsService: '', ejsTemplate: '', ejsKey: '', 
  eventId: '', eventStarted: 0 };
const START_HOLD_MS = 400;   // spin must stay above "start" this long to trigger
const STOP_HOLD_MS = 1000;   // spin must stay below "stop" this long to end
const REARM_QUIET_MS = 1500; // arm must be still this long before re-arming
const SNAPS = 20;            // at most this many photos from every recording
// Photo times (seconds into the spin): one every settings.photoGap seconds, up to SNAPS.
function snapTimesFor(dur) {
  const gap = Number(settings.photoGap) || 1, out = [];
  for (let t = gap; t < dur - 0.05 && out.length < SNAPS; t += gap) out.push(t);
  return out.length ? out : [dur / 2];
}
const THUMB_FRAME = 5;       // the iPad's thumbnail is this frame of the video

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
  // Both are required: the booth records video with sound.
  const stream = await navigator.mediaDevices.getUserMedia({
    video: { facingMode: settings.camera, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: FPS } },
    audio: { echoCancellation: false, noiseSuppression: false },
  });
  let v = stream.getVideoTracks()[0]; const a = stream.getAudioTracks()[0];
  if (!v || !a) { stream.getTracks().forEach((t) => t.stop()); throw Object.assign(new Error(!v ? 'no camera' : 'no microphone'), { name: 'NotFoundError' }); }
  if (settings.camera === 'environment' && settings.lens === 'ultra') v = await useUltraWide(stream, v);
  s.lensUltra = /ultra/i.test(v.label || '');
  await bestResolution(v);
  s.stream = stream;
  s.audioTrack = a;
  // iPhone stops the camera and microphone when the app goes to the background or a call comes in.
  [v, a].forEach((t) => t.addEventListener('ended', () => { if (s.stream === stream) needRestart(); }));
  cam.srcObject = stream;
  await cam.play().catch(() => {});
}
// Ultra-wide (0.5x): iPhones list it as its own camera ("Back Ultra Wide Camera"). Swap it in when asked.
async function useUltraWide(stream, v) {
  if (/ultra/i.test(v.label || '')) return v;
  const devs = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  const uw = devs.find((d) => d.kind === 'videoinput' && /ultra/i.test(d.label));
  if (!uw) { toast('This phone has no ultra-wide lens Safari can use, so the normal lens is on.', 5000); return v; }
  try {
    const s2 = await navigator.mediaDevices.getUserMedia({ video: { deviceId: { exact: uw.deviceId }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: FPS } } });
    const nv = s2.getVideoTracks()[0];
    stream.removeTrack(v); v.stop(); stream.addTrack(nv);
    return nv;
  } catch (e) { toast('Could not turn on the ultra-wide lens (' + (e.name || e.message) + '), so the normal lens is on.', 5000); return v; }
}
// An upright iPhone may read "1920 wide, 1080 high" the wrong way round and fall back to a smaller
// picture. Try both ways round and keep whichever gives the most pixels (full HD or better).
async function bestResolution(track) {
  const px = () => { const st = track.getSettings(); return (st.width || 0) * (st.height || 0); };
  if (settings.lens === 'ultra') await zoomOut(track);
  if (fullView()) { // whole sensor: 4:3 modes, largest that works
    // keep the camera's own orientation (upright phone = portrait picture)
    const st0 = track.getSettings(), portrait = (st0.height || cam.videoHeight) > (st0.width || cam.videoWidth);
    const r43 = () => { const st = track.getSettings(), a = Math.max(st.width, st.height) / Math.min(st.width, st.height); return Math.abs(a - 4 / 3) < 0.05 && (st.height > st.width) === portrait; };
    const sz = portrait ? [[1440, 1920], [960, 1280], [1920, 1440], [1280, 960]] : [[1920, 1440], [1280, 960], [1440, 1920], [960, 1280]];
    for (const c of sz.map(([w, h]) => ({ width: { ideal: w }, height: { ideal: h } }))) {
      try { await track.applyConstraints({ ...c, frameRate: { ideal: FPS } }); } catch (_) { continue; }
      if (r43()) return showCamInfo(track);
    }
  }
  const tries = [
    { width: { ideal: 1920 }, height: { ideal: 1080 } },
    { width: { ideal: 1080 }, height: { ideal: 1920 } },
    { width: { ideal: 1920 }, height: { ideal: 1440 } },
    { width: { ideal: 1440 }, height: { ideal: 1920 } },
  ];
  let best = { c: tries[0], n: px() };
  if (best.n >= 1920 * 1080) return showCamInfo(track);
  for (const c of tries.slice(1)) {
    try { await track.applyConstraints({ ...c, frameRate: { ideal: FPS } }); } catch (_) { continue; }
    const n = px(); if (n > best.n) best = { c, n };
    if (n >= 1920 * 1080) break;
  }
  try { await track.applyConstraints({ ...best.c, frameRate: { ideal: FPS } }); } catch (_) {}
  showCamInfo(track);
}
// Some cameras offer zoom below 1 (e.g. iPhone's combined back camera): use the widest.
async function zoomOut(track) {
  const cap = track.getCapabilities ? track.getCapabilities() : {};
  if (cap.zoom && cap.zoom.min < (track.getSettings().zoom || 1)) { try { await track.applyConstraints({ advanced: [{ zoom: cap.zoom.min }] }); } catch (_) {} }
}
function showCamInfo(track) {
  const st = track.getSettings(), w = st.width || cam.videoWidth, h = st.height || cam.videoHeight;
  const long = Math.max(w || 0, h || 0);
  const el = $('#camInfo');
  if (el) el.textContent = `${settings.camera === 'user' ? (fullView() ? 'Front camera, widest (whole picture)' : 'Front camera') : s.lensUltra ? 'Ultra-wide lens (0.5×)' : 'Wide lens (1×)'}: ${w}×${h}${st.frameRate ? ' at ' + Math.round(st.frameRate) + ' fps' : ''} · saved as 1080×1920 at ${VIDEO_BPS / 1e6} Mbps`
    + (long && long < 1920 ? ' ⚠︎ the camera is giving less than full HD, so videos will be softer' : '');
}
function cameraHelp(e) {
  const n = e && e.name;
  if (n === 'NotAllowedError' || n === 'SecurityError') return 'Camera or microphone access is blocked. In Safari tap “aA” → Website Settings → set Camera and Microphone to Allow. In the home-screen app: iPhone Settings → Apps → Safari → Camera and Microphone → Allow. Then tap Start booth again.';
  if (n === 'NotFoundError' || n === 'OverconstrainedError') return 'No ' + (/micro/.test((e && e.message) || '') ? 'microphone' : 'camera') + ' was found. Close other apps that use the camera or microphone, then tap Start booth again.';
  if (n === 'NotReadableError' || n === 'AbortError') return 'The camera or microphone is busy (a call, FaceTime or another app). Close it, then tap Start booth again.';
  return 'Camera and microphone are needed (' + ((e && e.message) || n) + '). In Safari tap “aA” → Website Settings → set Camera and Microphone to Allow, or iPhone Settings → Apps → Safari → Camera and Microphone → Allow. Then tap Start booth again.';
}
function needRestart() {
  if (s.phase === 'recording') stopRecording();
  $('#splash').hidden = false;
  $('#splashErr').textContent = 'The camera or microphone stopped. Tap Start booth to turn them back on.';
}
document.addEventListener('visibilitychange', () => {
  const dead = s.stream && s.stream.getTracks().some((t) => t.readyState === 'ended');
  if (document.visibilityState === 'visible' && dead) needRestart();
});

/* ---------- render loop: camera + frame -> canvas ---------- */
function drawFrameImage(ctx) {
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
// Camera + frame image, stabilized, into a 1080x1920 canvas.
function drawScene(ctx, src, overlay = true, tf = null) {
  const vw = src.videoWidth, vh = src.videoHeight;
  if (vw && vh) {
    const full = fullView(), sc = fitScale(W, H, vw, vh), dw = vw * sc, dh = vh * sc; // cover, or whole picture
    const mirror = settings.camera === 'user';
    ctx.save();
    if (tf) { // stabilizer: undo the shake, zoomed in so the edges stay filled
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
      ctx.translate(W / 2 + tf.dx, H / 2 + tf.dy); ctx.rotate(tf.rot); ctx.scale(tf.zoom, tf.zoom); ctx.translate(-W / 2, -H / 2);
    }
    if (mirror) { ctx.translate(W, 0); ctx.scale(-1, 1); }
    if (full) { // dim, enlarged copy behind the whole picture, so the space above and below isn't plain black
      const cs = Math.max(W / vw, H / vh) * 1.1, cw = vw * cs, ch = vh * cs;
      ctx.fillStyle = '#000'; ctx.fillRect(-W, -H, 3 * W, 3 * H);
      ctx.globalAlpha = 0.35; ctx.drawImage(src, (W - cw) / 2, (H - ch) / 2, cw, ch); ctx.globalAlpha = 1;
    }
    ctx.drawImage(src, (W - dw) / 2, (H - dh) / 2, dw, dh);
    ctx.restore();
  } else {
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
  }
  if (overlay) drawFrameImage(ctx);
}
const jpeg = (canvas, q = 0.85) => new Promise((res) => canvas.toBlob(res, 'image/jpeg', q));
function smallCopy(scale) {
  const c = document.createElement('canvas'); c.width = W * scale; c.height = H * scale;
  c.getContext('2d').drawImage(stage, 0, 0, c.width, c.height); return c;
}
function render() {
  drawScene(ctx, cam, true, stabAt(performance.now() - GYRO_LAG_MS));
  if (s.phase === 'recording') {
    if (++s.frameNo === THUMB_FRAME) s.thumbP = jpeg(smallCopy(0.5), 0.8);
    // Photos: one every photoGap seconds, straight from the picture being recorded (frame included).
    const el = (performance.now() - s.recStart) / 1000;
    if (s.snapAt < s.snapTimes.length && el >= s.snapTimes[s.snapAt]) { s.snapAt++; s.snaps.push(jpeg(stage)); }
  }
  requestAnimationFrame(render);
}

/* ---------- frame overlay ---------- */
// Ready-made frames (frames/<id>.webp, preview frames/<id>-s.webp).
const FRAMES = [
  ['grinch', 'Brunch with the Grinch'], ['candy-cane', 'Candy Cane Christmas'], ['winter-wonderland', 'Winter Wonderland'],
  ['feliz-navidad', 'Feliz Navidad'], ['santas-nice-list', "Santa's Nice List"], ['christmas-river', 'Christmas on the River'],
  ['peoria-downtown', 'Peoria Downtown'],
];
async function frameGrid() {
  const cur = (await kvGet('frameId')) || ((await kvGet('frame')) ? 'custom' : 'none');
  const g = $('#frameGrid'); g.innerHTML = '';
  const add = (id, label, img) => {
    const b = document.createElement('button');
    b.className = (img ? '' : 'none ') + (id === cur ? 'on' : ''); b.title = label; b.setAttribute('aria-label', label);
    if (img) { const i = new Image(); i.src = img; i.alt = label; b.append(i); } else b.textContent = label;
    b.onclick = () => chooseFrame(id);
    g.append(b);
  };
  add('none', 'No frame');
  for (const [id, label] of FRAMES) add(id, label, `frames/${id}-s.webp`);
  if (cur === 'custom') {
    const b = await kvGet('frame');
    if (b) { if (s.frameUrl) URL.revokeObjectURL(s.frameUrl); s.frameUrl = URL.createObjectURL(b); add('custom', 'Your upload', s.frameUrl); }
  }
}
async function chooseFrame(id) {
  try {
    if (id === 'none') { await kvDel('frame'); s.frame = null; $('#frameWarn').textContent = ''; }
    else if (id !== 'custom') {
      const r = await fetch(`frames/${id}.webp`); if (!r.ok) throw new Error('not found');
      const b = await r.blob(); await loadFrameBlob(b); await kvSet('frame', b);
      settings.frameFit = 'stretch'; saveSettings(); $('#frameFit').value = 'stretch';
    }
    await kvSet('frameId', id);
    const f = FRAMES.find((x) => x[0] === id);
    toast(id === 'none' ? 'No frame' : (f ? f[1] : 'Your frame') + ' ✓');
  } catch (e) { toast('Could not load that frame: ' + e.message, 4000); }
  frameGrid();
}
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
  stabMotion(r, performance.now());
}

/* ---------- stabilizer (gyroscope based) ----------
 * The gyroscope measures how the phone turns. The steady turn of the arm is kept; the fast
 * wobble on top of it (the shake) is measured as a small angle on each axis, and every camera
 * frame is shifted/rotated back by that angle. The picture is zoomed in a little to leave room. */
const STAB = { normal: { zoom: 1.12, maxDeg: 3 }, strong: { zoom: 1.25, maxDeg: 6 } };
// Front camera "Widest": show the camera's whole picture (fit inside) instead of cropping it to fill.
const fullView = () => settings.camera === 'user' && settings.lens === 'ultra';
const fitScale = (w, h, vw, vh) => (fullView() ? Math.min : Math.max)(w / vw, h / vh);
// Focal length in pixels of this 1080x1920 picture (ultra-wide is half the main lens), smaller when the whole picture is shown.
const fpx = () => { const vw = cam.videoWidth, vh = cam.videoHeight;
  const k = vw && vh ? fitScale(W, H, vw, vh) / Math.max(W / vw, H / vh) : 1; return (s.lensUltra ? 700 : 1400) * k; };
let GYRO_LAG_MS = Number(localStorage.getItem('booth360.gyroLag')) || 40; // a camera frame reaches the page about this much after it was taken
const SHAKE_TAU = 0.35;   // seconds: turning that changes faster than this counts as shake
const stab = { lp: [0, 0, 0], j: [0, 0, 0], ang: [0, 0, 0], last: 0, hist: [],
  kx: Number(localStorage.getItem('booth360.stab.kx')) || 1, ky: Number(localStorage.getItem('booth360.stab.ky')) || 1 };
function stabMotion(r, t) {
  const dt = stab.last ? Math.min(0.1, (t - stab.last) / 1000) : 0; stab.last = t;
  if (!dt) return;
  const rates = [r.alpha || 0, r.beta || 0, r.gamma || 0]; // deg/s around the screen axis, left-right axis, up-down axis
  const k = 1 - Math.exp(-dt / SHAKE_TAU), leak = Math.exp(-dt / (2 * SHAKE_TAU));
  for (let i = 0; i < 3; i++) {
    stab.lp[i] += (rates[i] - stab.lp[i]) * k;                  // the steady part of the turn
    stab.j[i] = (stab.j[i] + (rates[i] - stab.lp[i]) * dt) * leak; // the shake, as an angle that settles back to 0
    stab.ang[i] += rates[i] * dt;                                   // the full turn, for self-calibration
  }
  stab.hist.push([t, stab.j[0], stab.j[1], stab.j[2], stab.ang[1], stab.ang[2]]);
  if (stab.hist.length > 400) stab.hist.shift();
}
// How to move the camera picture taken at time t (performance.now()) to cancel the shake.
function histAt(t) {
  for (let i = stab.hist.length - 1; i >= 0; i--) if (stab.hist[i][0] <= t) return stab.hist[i];
  return stab.hist[0] || [0, 0, 0, 0, 0, 0];
}
function stabAt(t) {
  const cfg = STAB[settings.stab];
  if (!cfg) return null;
  const h = histAt(t);
  const rad = (d) => Math.max(-cfg.maxDeg, Math.min(cfg.maxDeg, d)) * Math.PI / 180;
  const sgn = settings.camera === 'user' ? 1 : -1, f = fpx() * cfg.zoom;
  const mx = (cfg.zoom - 1) * W / 2, my = (cfg.zoom - 1) * H / 2;
  return { zoom: cfg.zoom, rot: -rad(h[1]),
    dx: Math.max(-mx, Math.min(mx, stab.kx * sgn * f * Math.tan(rad(h[3])))),
    dy: Math.max(-my, Math.min(my, stab.ky * sgn * f * Math.tan(rad(h[2])))) };
}

/* Self-calibration: every phone's camera reaches the page with a different delay, and a wrong
 * delay makes the shake worse instead of better. So the app watches how the picture really moves
 * (a tiny grey copy of each camera frame, compared with the one before) and finds the delay,
 * direction and strength that best match the gyroscope. It keeps adjusting while the arm moves. */
const cal = { c: null, x: null, prev: null, samples: [], lastFit: 0 };
const CW = 64, CH = 112, SR = 6; // grey copy size and search range, in its pixels
function calFrame(now) {
  if (!cal.c) { cal.c = document.createElement('canvas'); cal.c.width = CW; cal.c.height = CH; cal.x = cal.c.getContext('2d', { willReadFrequently: true }); }
  const vw = cam.videoWidth, vh = cam.videoHeight; if (!vw) return;
  const sc = fitScale(CW, CH, vw, vh), dw = vw * sc, dh = vh * sc;
  cal.x.fillStyle = '#000'; cal.x.fillRect(0, 0, CW, CH);
  cal.x.save(); if (settings.camera === 'user') { cal.x.translate(CW, 0); cal.x.scale(-1, 1); }
  cal.x.drawImage(cam, (CW - dw) / 2, (CH - dh) / 2, dw, dh); cal.x.restore();
  const d = cal.x.getImageData(0, 0, CW, CH).data, g = new Float32Array(CW * CH);
  for (let i = 0; i < g.length; i++) g[i] = d[i * 4] * 0.3 + d[i * 4 + 1] * 0.59 + d[i * 4 + 2] * 0.11;
  const p = cal.prev; cal.prev = { g, t: now };
  if (!p || now - p.t > 120) return;
  // Best match of the previous frame within ±SR pixels (sum of absolute differences, every 2nd pixel).
  let best = Infinity, bx = 0, by = 0; const sad = new Float32Array((2 * SR + 1) ** 2);
  for (let oy = -SR; oy <= SR; oy++) for (let ox = -SR; ox <= SR; ox++) {
    let sum = 0;
    for (let y = SR + 4; y < CH - SR - 4; y += 2) { const r = y * CW, r2 = (y - oy) * CW - ox; for (let x = SR + 4; x < CW - SR - 4; x += 2) sum += Math.abs(g[r + x] - p.g[r2 + x]); }
    sad[(oy + SR) * (2 * SR + 1) + ox + SR] = sum;
    if (sum < best) { best = sum; bx = ox; by = oy; }
  }
  if (Math.abs(bx) === SR || Math.abs(by) === SR) return; // moved too far to measure
  const at = (ox, oy) => sad[(oy + SR) * (2 * SR + 1) + ox + SR];
  const sub = (a, b, c) => { const den = a - 2 * b + c; return den > 0 ? 0.5 * (a - c) / den : 0; };
  const fx = bx + sub(at(bx - 1, by), best, at(bx + 1, by)), fy = by + sub(at(bx, by - 1), best, at(bx, by + 1));
  const toPx = Math.max(W / vw, H / vh) / sc; // grey-copy pixels -> 1080x1920 pixels
  cal.samples.push({ t0: p.t, t1: now, dx: fx * toPx, dy: fy * toPx });
  if (cal.samples.length > 150) cal.samples.shift();
  if (now - cal.lastFit > 2000) { cal.lastFit = now; calFit(); }
}
function calFit() {
  const S = cal.samples; if (S.length < 40) return;
  const sgn = settings.camera === 'user' ? 1 : -1, D = Math.PI / 180;
  let mvar = 0; for (const e of S) mvar += e.dx * e.dx + e.dy * e.dy;
  if (mvar / S.length < 0.5) return; // picture too still to learn from
  let bestLag = GYRO_LAG_MS, bestErr = Infinity, bestK = null;
  for (let lag = 0; lag <= 150; lag += 10) {
    let mpx = 0, ppx = 0, mpy = 0, ppy = 0; const pr = [];
    for (const e of S) {
      const a = histAt(e.t0 - lag), b = histAt(e.t1 - lag);
      // Picture motion the gyroscope predicts between the two frames (opposite of the correction).
      const px = -sgn * fpx() * (b[5] - a[5]) * D, py = -sgn * fpx() * (b[4] - a[4]) * D;
      pr.push([px, py]); mpx += e.dx * px; ppx += px * px; mpy += e.dy * py; ppy += py * py;
    }
    const kx = ppx ? mpx / ppx : 1, ky = ppy ? mpy / ppy : 1;
    let err = 0; S.forEach((e, i) => { err += (e.dx - kx * pr[i][0]) ** 2 + (e.dy - ky * pr[i][1]) ** 2; });
    if (err < bestErr) { bestErr = err; bestLag = lag; bestK = [kx, ky]; }
  }
  // Only trust a clear match, and move towards it gently.
  if (!bestK || bestErr > 0.6 * mvar) return;
  const clampK = (k) => Math.sign(k || 1) * Math.min(1.6, Math.max(0.5, Math.abs(k)));
  GYRO_LAG_MS = Math.round(GYRO_LAG_MS * 0.5 + bestLag * 0.5);
  stab.kx = stab.kx * 0.5 + clampK(bestK[0]) * 0.5; stab.ky = stab.ky * 0.5 + clampK(bestK[1]) * 0.5;
  localStorage.setItem('booth360.gyroLag', GYRO_LAG_MS);
  localStorage.setItem('booth360.stab.kx', stab.kx.toFixed(3)); localStorage.setItem('booth360.stab.ky', stab.ky.toFixed(3));
}
function calLoop() {
  if ('requestVideoFrameCallback' in HTMLVideoElement.prototype) {
    const cb = () => { if (settings.stab !== 'off' && s.phase === 'recording') { try { calFrame(performance.now()); } catch (e) { console.warn('calibration', e); } } cam.requestVideoFrameCallback(cb); };
    cam.requestVideoFrameCallback(cb);
  }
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
  if (!s.audioTrack || s.audioTrack.readyState !== 'live') { needRestart(); return; } // never record without sound
  s.manual = !!manual; // manual recordings run until Stop (or the time limit), not until the arm stops
  const out = stage.captureStream(FPS);
  out.addTrack(s.audioTrack);
  s.recMime = pickMime();
  s.chunks = [];
  s.recorder = new MediaRecorder(out, { ...(s.recMime && { mimeType: s.recMime }), videoBitsPerSecond: VIDEO_BPS });
  s.recorder.ondataavailable = (e) => e.data && e.data.size && s.chunks.push(e.data);
  s.recorder.onstop = finishRecording;
  s.recorder.start(1000);
  s.frameNo = 0; s.thumbP = null; s.snaps = []; s.snapAt = 0; s.snapTimes = snapTimesFor(settings.max + 1);
  s.recStart = performance.now();
  setPhase('recording');
  if (navigator.vibrate) navigator.vibrate(80);
}
function stopRecording() {
  if (s.phase !== 'recording') return;
  if (!s.snaps.length) s.snaps.push(jpeg(stage)); // very short recording: at least one photo
  setPhase('cooldown'); // until the arm stops; changed again in finishRecording if previewing
  s.recorder.stop();
}
async function finishRecording() {
  const type = (s.recorder.mimeType || s.recMime || 'video/mp4').split(';')[0];
  const blob = new Blob(s.chunks, { type });
  const dur = (performance.now() - s.recStart) / 1000;
  ensureEvent();
  const photos = (await Promise.all(s.snaps || [])).filter(Boolean);
  const thumb = s.thumbP ? await s.thumbP : null;
  s.snaps = [];
  const v = { id: Date.now(), created: new Date().toISOString(), type, blob, dur, thumb, photos, event: settings.eventName,
    eventId: settings.eventId, eventStarted: settings.eventStarted,
    upload: 'pending', tries: 0, emails: [] };
  try { await videoPut(v); } catch (err) { toast('Could not save video: ' + err.message, 4000); }
  s.lastVideo = v;
  refreshCount();
  if (settings.after === 'preview') showPreview(v);
  else toast('Saved ✓ video #' + (await videosAll()).length + (link.linked() ? '. Sending to the iPad…' : '. It goes to the iPad when the station is open.'), 3000);
  processQueue();
  link.sync();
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
      const b = document.createElement('b'); b.textContent = v.event || 'Old videos';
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
function announceEvent() { // lets the iPad open the new (empty) event folder right away
  link.event({ ev: settings.eventId, e: settings.eventName, es: settings.eventStarted });
}

/* ---------- sharing: upload to Cloudinary, QR code, email via EmailJS ----------
 * Every recording is queued for upload. Guests can type their email right away,
 * even offline: the email is queued and sent as soon as the video is online. */
const MAX_TRIES = 5;
const uploadReady = () => !!(settings.cloudName && settings.uploadPreset);
const emailReady = () => !!(settings.ejsService && settings.ejsTemplate && settings.ejsKey);
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const tagify = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

// Guest download page for an uploaded video (and its photos).
function shareUrl(v) {
  const u = new URL('get.html', location.href);
  u.search = ''; u.hash = '';
  u.searchParams.set('c', v.cloud);
  u.searchParams.set('p', v.publicId);
  u.searchParams.set('n', v.cloudPhotos || 0);
  return u.href;
}
const cloudInfo = (v) => ({ id: v.id, c: v.cloud, p: v.publicId, n: v.cloudPhotos || 0 });
const photosLeft = (v) => v.publicId && (v.photos || []).length && (v.cloudPhotos || 0) < v.photos.length && (v.photoTries || 0) < MAX_TRIES;
function badgeText(v) {
  if (v.publicId) return '☁︎ online';
  if (!uploadReady()) return v.stationSent ? '✓ on iPad' : '… not on iPad yet';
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
      let fresh = await videoGet(v.id);
      if (fresh && photosLeft(fresh)) { await uploadPhotos(fresh); fresh = await videoGet(v.id); }
      if (fresh && fresh.publicId && fresh.publicId !== v.publicId || fresh && fresh.cloudPhotos !== v.cloudPhotos) { link.cloud(cloudInfo(fresh)); refreshCount && refreshCount(); }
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

// The photos go next to the video online: <video id>_p0, _p1, ... (so one short link finds them all).
async function uploadPhotos(v) {
  let done = v.cloudPhotos || 0;
  for (; done < v.photos.length; done++) {
    if (s.phase === 'recording') break;
    const want = v.publicId + '_p' + done;
    const fd = new FormData();
    fd.append('file', v.photos[done], `booth360-${v.id}-${done + 1}.jpg`);
    fd.append('upload_preset', settings.uploadPreset);
    fd.append('public_id', want);
    fd.append('tags', 'booth360,photo');
    try {
      const r = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(settings.cloudName)}/image/upload`, { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.public_id) throw new Error((j.error && j.error.message) || 'HTTP ' + r.status);
      // If the upload preset adds its own folder, the photos can't be found next to the video: stop with a clear error.
      if (j.public_id !== want) throw new Error('the upload preset renames files (turn off its folder / unique filename options)');
    } catch (e) {
      await patchVideo(v.id, (r) => { r.cloudPhotos = done; r.photoTries = (r.photoTries || 0) + 1; r.photoError = e.message; });
      return;
    }
    await patchVideo(v.id, (r) => { r.cloudPhotos = done + 1; r.photoError = ''; });
  }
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

/* ---------- the iPad station: every video on this phone is sent to it (see link.js) ---------- */
let linkStatusWas = '';
const link = BoothLink.phone({
  list: async () => (await videosAll()).sort((a, b) => a.id - b.id)
    .map((v) => ({ id: v.id, blob: v.blob, thumb: v.thumb, photos: v.photos || [], meta: { e: v.event || '', at: v.id, ev: v.eventId || '', es: v.eventStarted || 0 } })),
  sent: (id) => patchVideo(id, (r) => { r.stationSent = true; }),
  clouds: async () => (await videosAll()).filter((v) => v.publicId && v.cloud).map(cloudInfo),
  paused: () => s.phase === 'recording',
  status: (st, text) => {
    const el = $('#linkStatus'); if (el) { el.textContent = text; el.className = 'linkstatus ' + st; }
    if (st === 'linked' && linkStatusWas !== 'linked' && linkStatusWas !== 'sending') toast('Connected to the iPad ✓');
    linkStatusWas = st;
  },
});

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
  bind('#setLens', 'lens');
  lensLabels();
  bind('#setStart', 'start', Number, { id: '#vStart', fmt: (v) => v + '°/s' });
  bind('#setStop', 'stop', Number, { id: '#vStop', fmt: (v) => v + '°/s' });
  bind('#setMode', 'mode');
  bind('#setMax', 'max', Number, { id: '#vMax', fmt: (v) => v + ' s' });
  bind('#setAfter', 'after');
  bind('#setStab', 'stab');
  bind('#setPhotoGap', 'photoGap', Number);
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
function lensLabels() {
  const o = $('#setLens').options, front = settings.camera === 'user';
  o[0].textContent = front ? 'Normal' : 'Wide (1×)';
  o[1].textContent = front ? 'Widest (whole camera picture)' : 'Ultra-wide (0.5×, fits more in)';
}
async function onSettingChange(key) {
  if (key === 'camera') lensLabels();
  if ((key === 'camera' || key === 'lens') && s.stream && s.phase !== 'recording') {
    try { await startCamera(); } catch (e) { toast(cameraHelp(e), 8000); }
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
    $('#splashErr').textContent = cameraHelp(e);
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
$('#btnFrame').onclick = () => { frameGrid(); openSheet('sheetFrame'); };
$('#btnSettings').onclick = () => openSheet('sheetSettings');
$('#btnGallery').onclick = () => openSheet('sheetGallery');
$('#frameFile').onchange = async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try { await loadFrameBlob(f); await kvSet('frame', f); await kvSet('frameId', 'custom'); toast('Frame added'); frameGrid(); }
  catch (err) { toast('Could not read that image: ' + err.message, 4000); }
  e.target.value = '';
};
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
  calLoop();
  setInterval(tick, 100);
  setInterval(processQueue, 20_000);
  window.addEventListener('online', processQueue);
  processQueue();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
