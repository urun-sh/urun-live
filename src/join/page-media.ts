/**
 * The meeting page's ears and mouth, installed before any page script runs and shared by every
 * driver. Ported from urun-sh/examples qwen-live/meeting/backend/meeting_runtime/media_hooks.py
 * (3d7df62e): no PulseAudio, everything rides the page's own WebRTC graph.
 *   Ears: every remote audio track is mixed into one AudioWorklet at 24 kHz; each ~100 ms of PCM16
 *   goes to the binding EARS_BINDING as base64.
 *   Mouth: `SPEAK(b64)` queues PCM16 24 kHz on a gap-free timeline into a MediaStreamDestination,
 *   whose track replaces the microphone on every audio sender. `FLUSH()` drops what is queued and
 *   not yet played (barge-in) and returns its milliseconds.
 * The camera (the avatar's video on a canvas) and the shared screen (a getDisplayMedia override)
 * belong here too when the room asks the call for video; this script carries voice only.
 */

export const PCM_RATE = 24_000;
export const EARS_BINDING = "__urunJoinEars";
export const SPEAK = "__urunJoinSpeak";
export const FLUSH = "__urunJoinFlush";
export const STATS = "__urunJoinStats";

export const PAGE_MEDIA_SCRIPT = `(() => {
  if (window.__urunJoinMedia) return;
  window.__urunJoinMedia = true;
  const RATE = ${PCM_RATE};
  const stats = { earTracks: 0, earChunks: 0, earPeak: 0, spoken: 0, flushedMs: 0, senders: 0 };

  const WORKLET = \`
    class UrunJoinEars extends AudioWorkletProcessor {
      constructor() { super(); this.buf = new Float32Array(${PCM_RATE / 10}); this.n = 0; }
      process(inputs) {
        const ch = inputs[0] && inputs[0][0];
        if (ch) {
          for (let i = 0; i < ch.length; i++) {
            this.buf[this.n++] = ch[i];
            if (this.n === this.buf.length) { this.port.postMessage(this.buf); this.buf = new Float32Array(this.buf.length); this.n = 0; }
          }
        }
        return true;
      }
    }
    registerProcessor('urun-join-ears', UrunJoinEars);
  \`;
  // Audio starts on first use, once the page runs: a blob URL made while Meet's document is still
  // being created hangs its renderer (measured 4 of 4 loads on 2026-12-18).
  let audio = null;
  function audioGraph() {
    if (!audio) {
      const ctx = new AudioContext({ sampleRate: RATE });
      const worklet = URL.createObjectURL(new Blob([WORKLET], { type: 'application/javascript' }));
      audio = { ctx, mouth: ctx.createMediaStreamDestination(), ready: ctx.audioWorklet.addModule(worklet) };
    }
    if (audio.ctx.state === 'suspended') audio.ctx.resume().catch(() => {});
    return audio;
  }

  function toBase64(f32) {
    const pcm = new Int16Array(f32.length);
    for (let i = 0; i < f32.length; i++) {
      const s = Math.max(-1, Math.min(1, f32[i]));
      pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const bytes = new Uint8Array(pcm.buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  // One ears node: WebAudio sums every input, so N remote tracks are one stream, never N interleaved.
  let ears = null;
  const earSources = new Map();
  async function earsNode() {
    const { ctx, ready } = audioGraph();
    await ready;
    if (!ears) {
      ears = new AudioWorkletNode(ctx, 'urun-join-ears');
      ears.port.onmessage = (event) => {
        stats.earChunks++;
        for (let i = 0; i < event.data.length; i++) { const v = Math.abs(event.data[i]); if (v > stats.earPeak) stats.earPeak = v; }
        const send = window.${EARS_BINDING};
        if (typeof send === 'function') send(toBase64(event.data));
      };
    }
    return ears;
  }
  // Chrome feeds a remote WebRTC track to WebAudio only while a media element plays it too.
  function keepFlowing(track) {
    const attach = () => {
      const el = document.createElement('audio');
      el.muted = true; el.autoplay = true; el.srcObject = new MediaStream([track]); el.style.display = 'none';
      document.documentElement.appendChild(el);
      track.addEventListener('ended', () => el.remove());
    };
    if (document.documentElement) attach(); else document.addEventListener('DOMContentLoaded', attach, { once: true });
  }
  function hear(track) {
    if (earSources.has(track.id)) return;
    const source = audioGraph().ctx.createMediaStreamSource(new MediaStream([track]));
    earSources.set(track.id, source);
    stats.earTracks = earSources.size;
    track.addEventListener('ended', () => {
      try { source.disconnect(); } catch (e) {}
      earSources.delete(track.id);
      stats.earTracks = earSources.size;
    });
    earsNode().then((node) => source.connect(node)).catch(() => {});
    keepFlowing(track);
  }

  // The mouth: one destination node; clones of its track replace the page's microphone on every
  // audio sender. getUserMedia stays native (Chromium's fake device): a page whose microphone is not
  // a capture device keeps asking for one.
  const ours = new WeakSet();
  function mouthTrack() {
    const track = audioGraph().mouth.stream.getAudioTracks()[0].clone();
    ours.add(track);
    return track;
  }
  function takeOver(sender) {
    const track = sender && sender.track;
    if (!track || track.kind !== 'audio' || ours.has(track)) return;
    sender.replaceTrack(mouthTrack()).catch(() => {});
  }

  const peers = new Set();
  const NativePC = window.RTCPeerConnection;
  class UrunJoinPC extends NativePC {
    constructor(...args) {
      super(...args);
      peers.add(this);
      this.addEventListener('track', (event) => { if (event.track.kind === 'audio') hear(event.track); });
      this.addEventListener('connectionstatechange', () => { if (this.connectionState === 'closed') peers.delete(this); });
    }
    // replaceTrack never renegotiates, so the swap is invisible to the far end.
    addTrack(...args) {
      const sender = super.addTrack(...args);
      takeOver(sender);
      return sender;
    }
    addTransceiver(...args) {
      const transceiver = super.addTransceiver(...args);
      takeOver(transceiver.sender);
      return transceiver;
    }
  }
  window.RTCPeerConnection = UrunJoinPC;
  // Every audio transceiver of a live connection that sends carries our track, active. Meet closes its
  // first connection on admission and sends from a new one, whose audio sender can start trackless
  // (item 4425: 744 bytes out, all call); a device switch or replaceTrack also puts another track on.
  setInterval(() => {
    let senders = 0;
    const sending = [];
    for (const pc of peers) {
      if (pc.connectionState === 'closed') continue;
      for (const t of pc.getTransceivers()) {
        if (t.stopped || !t.receiver.track || t.receiver.track.kind !== 'audio') continue;
        const track = t.sender.track;
        sending.push(t.direction + ':' + (track ? (ours.has(track) ? 'ours' : 'theirs') + '-' + track.readyState + (track.enabled ? '' : '-off') : 'none'));
        if (t.direction !== 'sendrecv' && t.direction !== 'sendonly') continue;
        if (!track || !ours.has(track)) t.sender.replaceTrack(mouthTrack()).catch(() => {});
        else senders++;
        const params = t.sender.getParameters();
        if (params.encodings && params.encodings.some((e) => e.active === false)) {
          params.encodings.forEach((e) => { e.active = true; });
          t.sender.setParameters(params).catch(() => {});
        }
      }
    }
    stats.senders = senders;
    stats.sending = sending.join(',');
  }, 1000);

  let next = 0;
  const playing = new Set();
  window.${SPEAK} = (b64) => {
    const bin = atob(b64);
    const n = bin.length >> 1;
    if (!n) return 0;
    const { ctx, mouth } = audioGraph();
    const buffer = ctx.createBuffer(1, n, RATE);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < n; i++) {
      const v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
      ch[i] = (v >= 0x8000 ? v - 0x10000 : v) / 0x8000;
    }
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.connect(mouth);
    const at = Math.max(ctx.currentTime, next);
    source.onended = () => playing.delete(source);
    playing.add(source);
    source.start(at);
    next = at + buffer.duration;
    stats.spoken += n;
    return Math.round((next - ctx.currentTime) * 1000);
  };
  window.${FLUSH} = () => {
    if (!audio) return 0;
    const ctx = audio.ctx;
    const dropped = Math.max(0, Math.round((next - ctx.currentTime) * 1000));
    for (const source of playing) { try { source.stop(); } catch (e) {} }
    playing.clear();
    next = ctx.currentTime;
    stats.flushedMs += dropped;
    return dropped;
  };
  // The counters, and each connection's state, its nominated candidate pair and its audio RTP bytes:
  // whether the meeting carries audio at all (item 4425: a guest alone in its call gets 0 bytes in).
  window.${STATS} = async () => {
    const ctx = audio && audio.ctx;
    let rtpIn = 0, rtpOut = 0;
    const pairs = [];
    const reports = await Promise.all([...peers].map((pc) => pc.getStats().catch(() => null)));
    for (const report of reports) {
      if (!report) continue;
      report.forEach((s) => {
        if (s.type === 'candidate-pair' && s.nominated) {
          const local = report.get(s.localCandidateId), remote = report.get(s.remoteCandidateId);
          pairs.push(s.state + ' ' + (local ? local.candidateType + '/' + local.protocol : '?') + '>' + (remote ? remote.candidateType + ' ' + remote.address + ':' + remote.port : '?'));
        }
        if (s.kind !== 'audio') return;
        if (s.type === 'inbound-rtp') rtpIn += s.bytesReceived || 0;
        if (s.type === 'outbound-rtp') rtpOut += s.bytesSent || 0;
      });
    }
    const out = {
      ...stats,
      earPeak: Math.round(stats.earPeak * 1000) / 1000,
      rtpIn,
      rtpOut,
      pcs: [...peers].map((pc) => pc.connectionState + '/' + pc.iceConnectionState).join(','),
      pairs: pairs.join(','),
      state: ctx ? ctx.state : 'idle',
      queuedMs: ctx ? Math.max(0, Math.round((next - ctx.currentTime) * 1000)) : 0,
    };
    stats.earPeak = 0;
    return out;
  };
})()`;
