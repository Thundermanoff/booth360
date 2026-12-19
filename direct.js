'use strict';
/* Booth360 direct transfer: iPhone -> iPad without any cloud account.
 *
 * 1. Preferred: a private, encrypted peer-to-peer WebRTC data channel. The ntfy.sh topic the
 *    devices are paired on is used only to exchange the small "how to connect" messages.
 * 2. Fallback, when a network blocks peer-to-peer: the file is posted to the same ntfy topic as
 *    an attachment (max 15 MB; ntfy deletes it after a few hours). The iPad downloads it at once
 *    and keeps its own copy.
 */
window.Direct = (() => {
  const RTC = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
  const CHUNK = 64 * 1024;
  const FALLBACK_MAX = 15 * 1024 * 1024;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const rid = () => Array.from(crypto.getRandomValues(new Uint8Array(9)), (b) => b.toString(36).padStart(2, '0')).join('');
  const topicUrl = (topic) => 'https://ntfy.sh/' + encodeURIComponent(topic);

  async function post(topic, obj) {
    const r = await fetch(topicUrl(topic), { method: 'POST', body: JSON.stringify(obj) });
    if (!r.ok) throw new Error('relay HTTP ' + r.status);
  }
  // Non-trickle ICE: wait (briefly) until all candidates are in the SDP, then send it in one message.
  function iceDone(pc, ms) {
    if (pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      pc.addEventListener('icegatheringstatechange', () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); res(); } });
    });
  }
  // Keep SDP under ntfy's 4 KB message limit: drop TCP candidates, which we never need.
  const slim = (sdp) => sdp.split('\r\n').filter((l) => !(l.startsWith('a=candidate') && / tcp /i.test(l))).join('\r\n');
  const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(what + ' timed out'); })]);

  /* ---------------- sender (iPhone) ---------------- */
  async function sendP2P(topic, blob, meta, onProgress) {
    const sid = rid();
    const pc = new RTCPeerConnection(RTC);
    const dc = pc.createDataChannel('video', { ordered: true });
    const es = new EventSource(topicUrl(topic) + '/sse');
    try {
      await withTimeout(new Promise((res, rej) => { es.onopen = res; es.onerror = () => es.readyState === 2 && rej(new Error('relay closed')); }), 8000, 'relay');
      const answer = new Promise((res) => {
        es.onmessage = (m) => {
          try { const d = JSON.parse(m.data); const x = d.event === 'message' && JSON.parse(d.message); if (x && x.t === 'rtc-answer' && x.sid === sid) res(x); } catch (_) {}
        };
      });
      await pc.setLocalDescription(await pc.createOffer());
      await iceDone(pc, 3000);
      await post(topic, { t: 'rtc-offer', sid, sdp: slim(pc.localDescription.sdp) });
      const a = await withTimeout(answer, 15000, 'iPad answer');
      await pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
      if (dc.readyState !== 'open') await withTimeout(new Promise((res) => { dc.onopen = res; }), 15000, 'connection');

      const ack = new Promise((res) => { dc.onmessage = (e) => { try { if (JSON.parse(e.data).kind === 'ack') res(); } catch (_) {} }; });
      dc.send(JSON.stringify({ kind: 'meta', ...meta, size: blob.size, type: blob.type }));
      dc.bufferedAmountLowThreshold = 1 << 20;
      const buf = await blob.arrayBuffer();
      for (let off = 0; off < buf.byteLength; off += CHUNK) {
        if (dc.bufferedAmount > 4 << 20) await new Promise((res) => { dc.onbufferedamountlow = () => { dc.onbufferedamountlow = null; res(); }; });
        dc.send(buf.slice(off, off + CHUNK));
        if (onProgress) onProgress(Math.min(1, (off + CHUNK) / buf.byteLength));
      }
      dc.send(JSON.stringify({ kind: 'end' }));
      await withTimeout(ack, 30000, 'iPad confirmation');
      return 'direct';
    } finally {
      es.close();
      setTimeout(() => pc.close(), 500);
    }
  }

  async function sendViaRelay(topic, blob, meta) {
    if (blob.size > FALLBACK_MAX) throw new Error('video too big for the relay (' + Math.round(blob.size / 1048576) + ' MB)');
    const q = new URLSearchParams({ filename: 'booth360-' + meta.id + '.mp4', message: JSON.stringify({ t: 'booth360-file', ...meta }) });
    const r = await fetch(topicUrl(topic) + '?' + q, { method: 'PUT', body: blob });
    if (!r.ok) throw new Error('relay HTTP ' + r.status + ' ' + (await r.text().catch(() => '')).slice(0, 120));
    return 'relay';
  }

  async function send(topic, blob, meta, onProgress) {
    try { return await sendP2P(topic, blob, meta, onProgress); }
    catch (e) { console.warn('peer-to-peer failed, using relay', e); return sendViaRelay(topic, blob, meta); }
  }

  /* ---------------- receiver (iPad) ---------------- */
  // Call for every ntfy message on the paired topic. onVideo(meta, blob) must store the video.
  async function handle(topic, d, x, onVideo, onProgress) {
    const fresh = Date.now() / 1000 - (d.time || 0) < 60; // ignore offers replayed from history
    if (x.t === 'rtc-offer' && fresh && typeof x.sdp === 'string') return answer(topic, x, onVideo, onProgress);
    if (x.t === 'booth360-file' && d.attachment && d.attachment.url) {
      const r = await fetch(d.attachment.url);
      if (!r.ok) throw new Error('download HTTP ' + r.status);
      return onVideo(x, await r.blob());
    }
  }
  async function answer(topic, offer, onVideo, onProgress) {
    const pc = new RTCPeerConnection(RTC);
    pc.ondatachannel = (e) => {
      const dc = e.channel; dc.binaryType = 'arraybuffer';
      let meta = null, parts = [], got = 0;
      dc.onmessage = async (ev) => {
        if (typeof ev.data !== 'string') {
          parts.push(ev.data); got += ev.data.byteLength;
          if (meta && onProgress) onProgress(got / meta.size);
          return;
        }
        const m = JSON.parse(ev.data);
        if (m.kind === 'meta') { meta = m; parts = []; got = 0; }
        else if (m.kind === 'end' && meta) {
          const blob = new Blob(parts, { type: meta.type || 'video/mp4' });
          parts = [];
          if (blob.size !== meta.size) { console.warn('size mismatch', blob.size, meta.size); return; } // no ack: phone retries
          await onVideo(meta, blob);
          dc.send(JSON.stringify({ kind: 'ack', id: meta.id }));
          setTimeout(() => pc.close(), 2000);
        }
      };
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    await iceDone(pc, 3000);
    await post(topic, { t: 'rtc-answer', sid: offer.sid, sdp: slim(pc.localDescription.sdp) });
    setTimeout(() => { if (pc.connectionState !== 'connected') pc.close(); }, 60000);
  }

  return { send, handle };
})();
