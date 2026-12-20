'use strict';
/* Booth360 link: the iPhone sends its videos straight to the iPad. No account, no pairing.
 *
 * Both apps have the same built-in link name. The iPad station registers it on the free
 * PeerJS server (which only introduces the two devices); the phone looks for it, connects
 * and the videos go device to device over an encrypted WebRTC channel.
 * When they connect, the iPad says which videos it already has and the phone sends every
 * other one, so the iPad ends up with all of them, old ones included.
 *
 * Privacy note: this repository is public, so the link name below is visible to anyone who
 * reads it. Change it here (any random letters) to make your own private link. */
window.BoothLink = (() => {
  // A device can use another link name (localStorage 'booth360.link'), e.g. for tests.
  const LINK = localStorage.getItem('booth360.link') || 'booth360-daa58hjjga1ild7k1a7n3lbs';
  const IPAD_ID = LINK + '-ipad';
  const OPTS = { debug: 0, config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }] } };
  const CHUNK = 64 * 1024;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const RETRY_MS = 4000;
  // Send a header message, then the file in chunks, without overfilling the channel.
  async function streamBlob(c, header, blob) {
    c.send(JSON.stringify({ ...header, size: blob.size, type: blob.type || 'video/mp4' }));
    for (let off = 0; off < blob.size; off += CHUNK) {
      if (!c.open) throw new Error('connection lost');
      const dc = c.dataChannel;
      while (dc && dc.bufferedAmount + (c.bufferSize || 0) * CHUNK > 1024 * 1024) { await sleep(15); if (!c.open) throw new Error('connection lost'); }
      c.send(await blob.slice(off, off + CHUNK).arrayBuffer());
    }
  }

  /* ---------------- phone side ---------------- */
  // api: { list(): videos [{id, blob, meta}] oldest first, sent(id), status(state, text), paused() }
  function phone(api) {
    let peer = null, conn = null, have = null, busy = false, again = false, timer = 0;
    const waiters = new Map();
    const status = (st, text) => api.status && api.status(st, text);

    function start() {
      clearTimeout(timer);
      try { if (peer) peer.destroy(); } catch (_) {}
      peer = new Peer(OPTS);
      peer.on('open', dial);
      peer.on('disconnected', () => { try { peer.reconnect(); } catch (_) { later(start); } });
      peer.on('error', (e) => {
        if (e.type === 'peer-unavailable') { status('away', 'iPad station not open'); later(dial); }
        else { status('away', 'No internet connection'); later(start); }
      });
    }
    function later(fn) { clearTimeout(timer); timer = setTimeout(fn, RETRY_MS); }
    function dial() {
      if (!peer || peer.destroyed || peer.disconnected) return later(start);
      if (conn && conn.open) return;
      status('looking', 'Looking for the iPad…');
      const c = peer.connect(IPAD_ID, { reliable: true, serialization: 'raw' });
      conn = c; have = null;
      const giveUp = setTimeout(() => { if (!c.open) { try { c.close(); } catch (_) {} later(dial); } }, 15000);
      c.on('open', () => { clearTimeout(giveUp); status('linked', 'Connected to the iPad ✓'); });
      c.on('data', (d) => {
        let m; try { m = JSON.parse(d); } catch (_) { return; }
        if (m.t === 'have') { have = new Set(m.ids.map(String)); sync(); }
        if (m.t === 'got') { have && have.add(String(m.id)); const w = waiters.get(String(m.id)); if (w) w(); }
      });
      const lost = () => { clearTimeout(giveUp); if (conn === c) { conn = null; have = null; status('away', 'Lost the iPad, reconnecting…'); later(dial); } };
      c.on('close', lost); c.on('error', lost);
    }

    async function sendOne(v) {
      // Thumbnail and photos first, then the video; the iPad confirms once the video is in.
      if (v.thumb) await streamBlob(conn, { t: 'extra', id: String(v.id), k: 't' }, v.thumb);
      for (let i = 0; i < (v.photos || []).length; i++) await streamBlob(conn, { t: 'extra', id: String(v.id), k: 'p' + i }, v.photos[i]);
      await streamBlob(conn, { t: 'file', id: String(v.id), meta: v.meta }, v.blob);
      await new Promise((res, rej) => {
        const t = setTimeout(() => { waiters.delete(String(v.id)); rej(new Error('iPad did not confirm')); }, 60000);
        waiters.set(String(v.id), () => { clearTimeout(t); waiters.delete(String(v.id)); res(); });
      });
    }
    // Send every video the iPad doesn't have yet, oldest first, one at a time.
    async function sync() {
      if (busy) { again = true; return; }
      busy = true;
      try {
        do {
          again = false;
          if (!conn || !conn.open || !have) return;
          const todo = (await api.list()).filter((v) => !have.has(String(v.id)));
          let n = 0;
          for (const v of todo) {
            if (!conn || !conn.open) return;
            while (api.paused && api.paused()) await sleep(1000); // never while recording
            status('sending', `Sending to the iPad… ${++n} of ${todo.length}`);
            await sendOne(v);
            api.sent && api.sent(v.id);
          }
          if (conn && conn.open) status('linked', 'Connected to the iPad ✓' + (todo.length ? ' · all videos sent' : ''));
          // Tell the iPad which videos are online, so its QR codes download from there.
          if (api.clouds) for (const x of await api.clouds()) cloud(x);
        } while (again);
      } catch (e) {
        status('away', 'Send interrupted, retrying…');
        try { conn && conn.close(); } catch (_) {}
      } finally { busy = false; }
    }
    function event(ev) { if (conn && conn.open) conn.send(JSON.stringify({ t: 'event', ...ev })); }
    function cloud(x) { if (conn && conn.open) conn.send(JSON.stringify({ t: 'cloud', id: String(x.id), c: x.c, p: x.p, n: x.n })); }

    start();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (!peer || peer.destroyed || peer.disconnected)) start(); });
    return { sync, event, cloud, linked: () => !!(conn && conn.open) };
  }

  /* ---------------- iPad side ---------------- */
  // api: { ids(): ids it already has, video(meta, blob) -> Promise, event(ev), progress(fraction), status(state, text),
  //        extra(id, k, blob): its thumbnail ('t') or a photo ('p0'..), sent just before the video,
  //        guestBlob(id, key) -> Promise<{video, photos}|null>: a guest who scanned a video's QR code asks for it }
  function station(api) {
    let peer = null, timer = 0;
    const status = (st, text) => api.status && api.status(st, text);
    function start() {
      clearTimeout(timer);
      try { if (peer) peer.destroy(); } catch (_) {}
      status('looking', 'Starting…');
      peer = new Peer(IPAD_ID, OPTS);
      peer.on('open', () => status('ready', 'Waiting for the booth phone…'));
      peer.on('disconnected', () => { try { peer.reconnect(); } catch (_) { timer = setTimeout(start, RETRY_MS); } });
      peer.on('error', (e) => {
        status('away', e.type === 'unavailable-id' ? 'The station is open on another screen. Retrying…' : 'No internet connection. Retrying…');
        if (e.type !== 'peer-unavailable') timer = setTimeout(start, RETRY_MS);
      });
      peer.on('connection', accept);
    }
    function accept(c) {
      if (c.metadata && c.metadata.role === 'guest') return serveGuest(c);
      let cur = null, parts = [], got = 0;
      c.on('open', async () => {
        status('linked', 'Connected to the booth phone ✓');
        c.send(JSON.stringify({ t: 'have', ids: (await api.ids()).map(String) }));
      });
      c.on('data', async (d) => {
        if (typeof d === 'string') {
          let m; try { m = JSON.parse(d); } catch (_) { return; }
          const okExtra = m.t === 'extra' && /^(t|p\d{1,2})$/.test(m.k || '');
          if ((m.t === 'file' || okExtra) && /^\d{1,20}$/.test(m.id) && m.size > 0 && m.size < 500e6) { cur = m; parts = []; got = 0; }
          if (m.t === 'event') api.event && api.event(m);
          if (m.t === 'cloud' && /^\d{1,20}$/.test(m.id) && /^[\w-]{1,80}$/.test(m.c || '') && /^[\w\/.-]{1,250}$/.test(m.p || '') && m.n >= 0 && m.n <= 40) api.cloud && api.cloud(m);
          return;
        }
        if (!cur) return;
        parts.push(d); got += d.byteLength;
        if (cur.t === 'file') api.progress && api.progress(got / cur.size);
        if (got >= cur.size) finish();
      });
      async function finish() {
        const m = cur; cur = null;
        if (m.t === 'extra') {
          const blob = new Blob(parts, { type: 'image/jpeg' }); parts = [];
          try { await api.extra(m.id, m.k, blob); } catch (e) { console.warn('could not save photo', e); }
          return;
        }
        const blob = new Blob(parts, { type: /^video\/[\w.+-]+$/.test(m.type) ? m.type : 'video/mp4' }); parts = [];
        try { await api.video({ ...(m.meta || {}), id: m.id }, blob); c.send(JSON.stringify({ t: 'got', id: m.id })); }
        catch (e) { console.warn('could not save video', e); }
        status('linked', 'Connected to the booth phone ✓');
      }
      c.on('close', () => status('ready', 'Waiting for the booth phone…'));
    }
    // A guest's phone gets exactly one video, and only with that video's secret key from its QR code.
    function serveGuest(c) {
      c.on('data', async (d) => {
        let m; try { m = JSON.parse(d); } catch (_) { return; }
        if (m.t !== 'get' || !/^\d{1,20}$/.test(m.id || '') || !/^[a-z0-9]{8,32}$/.test(m.k || '')) return;
        const got = await api.guestBlob(m.id, m.k).catch(() => null);
        if (!got || !got.video) { c.send(JSON.stringify({ t: 'nope' })); return; }
        const photos = got.photos || [];
        try {
          await streamBlob(c, { t: 'file', id: m.id, photos: photos.length }, got.video);
          for (let i = 0; i < photos.length; i++) await streamBlob(c, { t: 'extra', id: m.id, k: 'p' + i }, photos[i]);
        } catch (_) { /* guest left */ }
      });
      setTimeout(() => { try { c.close(); } catch (_) {} }, 10 * 60_000);
    }
    start();
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (!peer || peer.destroyed || peer.disconnected)) start(); });
  }

  /* ---------------- guest side (get.html) ---------------- */
  // Download one video (and its photos) from the iPad station. Resolves with { video, photos }.
  function guest(id, key, progress) {
    return new Promise((resolve, reject) => {
      const peer = new Peer(OPTS);
      let done = false, cur = null, parts = [], got = 0, video = null, want = 0;
      const photos = [];
      const fail = (msg) => { if (done) return; done = true; clearTimeout(t); try { peer.destroy(); } catch (_) {} reject(new Error(msg)); };
      let t = 0; const arm = (ms) => { clearTimeout(t); t = setTimeout(() => fail('timeout'), ms); };
      arm(45000); // to connect; then up to 30 s without data counts as lost
      peer.on('error', (e) => fail(e.type === 'peer-unavailable' ? 'station-closed' : 'network'));
      peer.on('open', () => {
        const c = peer.connect(IPAD_ID, { reliable: true, serialization: 'raw', metadata: { role: 'guest' } });
        c.on('open', () => c.send(JSON.stringify({ t: 'get', id, k: key })));
        c.on('data', (d) => {
          if (typeof d === 'string') {
            let m; try { m = JSON.parse(d); } catch (_) { return; }
            if (m.t === 'nope') fail('not-found');
            if (m.t === 'file') { cur = m; want = Math.min(Number(m.photos) || 0, 40); parts = []; got = 0; arm(30000); }
            if (m.t === 'extra' && video) { cur = m; parts = []; got = 0; arm(30000); }
            return;
          }
          if (!cur) return;
          parts.push(d); got += d.byteLength; arm(30000);
          if (cur.t === 'file') progress && progress(got / cur.size);
          if (got < cur.size || done) return;
          if (cur.t === 'file') video = new Blob(parts, { type: /^video\/[\w.+-]+$/.test(cur.type) ? cur.type : 'video/mp4' });
          else photos.push(new Blob(parts, { type: 'image/jpeg' }));
          cur = null; parts = [];
          if (video && photos.length >= want) {
            done = true; clearTimeout(t); resolve({ video, photos });
            setTimeout(() => { try { peer.destroy(); } catch (_) {} }, 1000);
          }
        });
        c.on('close', () => fail('network'));
      });
    });
  }

  return { phone, station, guest };
})();
