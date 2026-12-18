/**
 * Copyright 2025-2026 Vexa.ai Inc. and the Vexa contributors.
 * Licensed under the Apache License, Version 2.0 (src/join/vexa/LICENSE).
 *
 * From Vexa-ai/vexa services/vexa-bot/core/src/services/screen-content.ts at 90e5c726 (v0.10.7): the
 * bot's virtual camera, which patches getUserMedia, enumerateDevices and the peer connection's
 * senders so the meeting sends a canvas, and turns the meeting camera on (enableCamera).
 * Changed by uRun: the canvas shows the call's H.264 (bridge tag 1, the avatar), decoded in the page
 * with WebCodecs, instead of drawn images, else a moving name card; the sender swap also covers
 * addTransceiver, replaceTrack and a sweep; each avatar frame is drawn when its voice is heard; a
 * second canvas (tag 2, the shared screen) answers getDisplayMedia while the call shares a screen, in
 * place of the Xvfb desktop; ScreenContentService's image and text API is gone; Jitsi's and Zoom's
 * camera buttons are added.
 *
 * The page script, installed before any meeting script runs (after page-media.ts's voice script):
 *   • Camera: every video track the page puts on a sender, or asks of getUserMedia, is a clone of the
 *     camera canvas's track. The canvas shows the avatar while it runs, else a card with the bot's
 *     name that keeps moving (a still canvas is sent at a frame or two a second, which receivers grade
 *     as a poor connection).
 *   • Lips: an avatar frame waits for the voice that arrived with it: the page's own voice queue
 *     (page-media.ts) when it plays the voice, and the wait the room passes for a voice played
 *     elsewhere; the longer of the two.
 *   • Screen: getDisplayMedia answers with a clone of the screen canvas's track, so the meeting's own
 *     Present (screen-share.ts) presents it; the canvas takes the source's size.
 * page-video.ts pushes access units with VIDEO_PUSH and follows the call with AVATAR_ON and SCREEN_ON.
 */
import type { Page } from "playwright-core";

import { FLUSH, SPEAK } from "../page-media";

/** Bridge binary tags from the call, once it acks the room's `media` ask (bridge-audio.ts). */
export const TAG_PCM = 0;
export const TAG_AVATAR = 1;
export const TAG_SCREEN = 2;

export const VIDEO_PUSH = "__urunJoinVideo";
export const AVATAR_ON = "__urunJoinAvatar";
export const SCREEN_ON = "__urunJoinScreen";
export const VIDEO_STATS = "__urunJoinVideoStats";

export const CAMERA_WIDTH = 1280;
export const CAMERA_HEIGHT = 720;

/** The page script for a bot called `name` (the card's text); install with context.addInitScript. */
export function virtualCameraScript(name: string): string {
	return `(() => {
  if (window.__urunJoinVideoInstalled) return;
  window.__urunJoinVideoInstalled = true;
  const NAME = ${JSON.stringify(name)};
  const CAM_W = ${CAMERA_WIDTH}, CAM_H = ${CAMERA_HEIGHT};
  const CARD_FPS = 15;
  // No avatar frame for this long: the card comes back (the avatar stalled or was turned off).
  const STALE_MS = 1500;
  // Frames wait for the voice at most this long; longer, the queued voice is not the avatar's own.
  const MAX_LEAD_MS = 1000;
  const MAX_QUEUED = 50;
  // urun: the camera's top layer bitrate floor (720p of a talking head).
  const CAMERA_BITRATE = 2500000;
  const stats = { avatarUnits: 0, avatarFrames: 0, avatarDrawn: 0, screenUnits: 0, screenFrames: 0, decodeErrors: 0, lastError: '',
    cameraSwaps: 0, cameraAsks: 0, displayAsks: 0, cameraSenders: 0, screenSenders: 0, sharpened: 0, leadMs: 0, maxLeadMs: 0, dropped: 0, lateFrames: 0, skipped: 0, codecs: {} };

  // ---- H.264 Annex B: whether an access unit holds an IDR slice, and its SPS.
  function scan(bytes) {
    let key = false, sps = null;
    for (let i = 0; i + 3 < bytes.length; i++) {
      if (bytes[i] !== 0 || bytes[i + 1] !== 0 || bytes[i + 2] !== 1) continue;
      const type = bytes[i + 3] & 0x1f;
      if (type === 5) key = true;
      else if (type === 7 && !sps) sps = bytes.subarray(i + 3, i + 7);
      i += 3;
    }
    return { key, sps };
  }
  const hex = (b) => b.toString(16).padStart(2, '0');

  // One decoder per stream; it waits for a keyframe with its SPS, and again after any error.
  function decoderFor(which, onFrame) {
    let decoder = null, codec = '', waitKey = true;
    function make(next) {
      if (decoder && decoder.state !== 'closed') { try { decoder.close(); } catch (e) {} }
      decoder = new VideoDecoder({
        output: onFrame,
        error: (e) => { stats.decodeErrors++; stats.lastError = which + ': ' + String(e && e.message || e); decoder = null; codec = ''; waitKey = true; },
      });
      decoder.configure({ codec: next, optimizeForLatency: true });
      codec = next;
      stats.codecs[which] = next;
    }
    return (bytes, at) => {
      const { key, sps } = scan(bytes);
      if (key && sps) {
        const next = 'avc1.' + hex(sps[1]) + hex(sps[2]) + hex(sps[3]);
        if (!decoder || decoder.state === 'closed' || next !== codec) make(next);
      }
      if (key && decoder) waitKey = false;
      if (waitKey || !decoder) { stats.dropped++; return; }
      // A decoder this far behind is not catching up: start again at the next keyframe.
      if (decoder.decodeQueueSize > 30) { waitKey = true; stats.dropped++; return; }
      try {
        decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: Math.round(at * 1000), data: bytes }));
      } catch (e) {
        stats.decodeErrors++; stats.lastError = which + ': ' + String(e && e.message || e); waitKey = true;
      }
    };
  }

  // ---- When the voice queued so far ends (performance.now() ms). page-media.ts plays it on a gap-free
  // timeline, so voice arriving now starts then: a frame arriving with it shows then too.
  let voiceEnd = 0;
  const speak = window.${SPEAK}, flush = window.${FLUSH};
  if (typeof speak === 'function') {
    window.${SPEAK} = (b64) => {
      const queuedMs = speak(b64);
      voiceEnd = performance.now() + queuedMs;
      return queuedMs;
    };
  }
  if (typeof flush === 'function') {
    window.${FLUSH} = () => {
      voiceEnd = 0;
      return flush();
    };
  }

  // ---- The camera canvas.
  function canvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  const cam = canvas(CAM_W, CAM_H);
  const cg = cam.getContext('2d', { alpha: false });
  const camStream = cam.captureStream();
  let avatarOn = false, lastAvatarAt = -1e9, nextAt = 0;
  const queued = [];

  function drawCard(now) {
    const t = now / 1000;
    const g = cg.createLinearGradient(0, 0, CAM_W, CAM_H);
    g.addColorStop(0, '#10151f'); g.addColorStop(1, '#1c2333');
    cg.fillStyle = g; cg.fillRect(0, 0, CAM_W, CAM_H);
    // A slow glow orbiting the badge: the card is never a still frame.
    const ox = CAM_W / 2 + Math.cos(t * 0.8) * 120, oy = CAM_H / 2 - 40 + Math.sin(t * 0.8) * 60;
    const glow = cg.createRadialGradient(ox, oy, 10, ox, oy, 360);
    glow.addColorStop(0, 'rgba(110,160,255,0.28)'); glow.addColorStop(1, 'rgba(110,160,255,0)');
    cg.fillStyle = glow; cg.fillRect(0, 0, CAM_W, CAM_H);
    const r = 92 + Math.sin(t * 2) * 4;
    cg.beginPath(); cg.arc(CAM_W / 2, CAM_H / 2 - 60, r, 0, Math.PI * 2);
    cg.fillStyle = '#3b6fd8'; cg.fill();
    const initials = NAME.split(/\\s+/).filter(Boolean).slice(0, 2).map((w) => w[0].toUpperCase()).join('') || '?';
    cg.fillStyle = '#fff'; cg.textAlign = 'center'; cg.textBaseline = 'middle';
    cg.font = '600 80px sans-serif'; cg.fillText(initials, CAM_W / 2, CAM_H / 2 - 56);
    cg.font = '500 48px sans-serif'; cg.fillText(NAME, CAM_W / 2, CAM_H / 2 + 110);
  }
  function drawAvatar(frame) {
    const w = frame.displayWidth, h = frame.displayHeight;
    const s = Math.min(CAM_W / w, CAM_H / h);
    const dw = Math.round(w * s), dh = Math.round(h * s);
    if (dw < CAM_W || dh < CAM_H) { cg.fillStyle = '#10151f'; cg.fillRect(0, 0, CAM_W, CAM_H); }
    cg.drawImage(frame, (CAM_W - dw) >> 1, (CAM_H - dh) >> 1, dw, dh);
    stats.avatarDrawn++;
  }
  const decodeAvatar = decoderFor('avatar', (frame) => {
    stats.avatarFrames++;
    // Decoded after its time: it is drawn at once (or passed over by a later one).
    if (frame.timestamp / 1000 < performance.now() - 20) stats.lateFrames++;
    queued.push(frame);
    while (queued.length > MAX_QUEUED) { queued.shift().close(); stats.dropped++; }
  });

  let lastCardAt = 0;
  setInterval(() => {
    const now = performance.now();
    let due = null;
    while (queued.length && queued[0].timestamp / 1000 <= now) { if (due) { due.close(); stats.skipped++; } due = queued.shift(); }
    if (due) {
      if (avatarOn) { drawAvatar(due); lastAvatarAt = now; }
      due.close();
    }
    if ((!avatarOn || now - lastAvatarAt > STALE_MS) && now - lastCardAt >= 1000 / CARD_FPS) { lastCardAt = now; drawCard(now); }
  }, 10);
  drawCard(performance.now());

  // ---- The screen canvas: the source's own size, each frame drawn as it decodes.
  const scr = canvas(1920, 1080);
  const sg = scr.getContext('2d', { alpha: false });
  sg.fillStyle = '#202124'; sg.fillRect(0, 0, scr.width, scr.height);
  const scrStream = scr.captureStream();
  let screenOn = false, firstScreen = null;
  const screenTracks = new Set();
  const decodeScreen = decoderFor('screen', (frame) => {
    stats.screenFrames++;
    if (scr.width !== frame.displayWidth || scr.height !== frame.displayHeight) { scr.width = frame.displayWidth; scr.height = frame.displayHeight; }
    sg.drawImage(frame, 0, 0);
    frame.close();
    if (firstScreen) { firstScreen(true); firstScreen = null; }
  });

  // ---- Senders: every video track a page puts on one becomes ours.
  const mine = new WeakSet();
  const peers = new Set();
  function cameraTrack() {
    const track = camStream.getVideoTracks()[0].clone();
    // urun: 'detail' keeps the resolution when bandwidth dips (a face blurs worse than it stutters).
    try { track.contentHint = 'detail'; } catch (e) {}
    mine.add(track);
    return track;
  }
  // urun: a client may present a copy of the shared track (Meet clones it, or runs it through a
  // processor), not the track getDisplayMedia gave. Clones of ours stay ours; and while the call
  // shares a screen, a video track that is not ours is that copy, never swapped for the camera (the
  // camera comes from our getUserMedia), so the meeting sees the shared screen, not the name card.
  const nativeClone = MediaStreamTrack.prototype.clone;
  MediaStreamTrack.prototype.clone = function () {
    const copy = nativeClone.call(this);
    if (mine.has(this)) mine.add(copy);
    if (screenTracks.has(this)) screenTracks.add(copy);
    return copy;
  };
  const nativeReplace = RTCRtpSender.prototype.replaceTrack;
  function takeOver(sender) {
    const track = sender && sender.track;
    if (!track || track.kind !== 'video' || mine.has(track) || screenOn) return;
    stats.cameraSwaps++;
    nativeReplace.call(sender, cameraTrack()).catch(() => {});
  }
  RTCRtpSender.prototype.replaceTrack = function (track) {
    if (track && track.kind === 'video' && !mine.has(track) && !screenOn) { stats.cameraSwaps++; return nativeReplace.call(this, cameraTrack()); }
    return nativeReplace.call(this, track);
  };
  // Prototype patches, not a subclass as upstream: they hold whatever else wraps RTCPeerConnection.
  const PC = RTCPeerConnection.prototype;
  const nativeAddTrack = PC.addTrack, nativeAddTransceiver = PC.addTransceiver;
  PC.addTrack = function (...args) {
    peers.add(this);
    const sender = nativeAddTrack.apply(this, args);
    takeOver(sender);
    return sender;
  };
  PC.addTransceiver = function (...args) {
    peers.add(this);
    const transceiver = nativeAddTransceiver.apply(this, args);
    takeOver(transceiver.sender);
    return transceiver;
  };
  for (const method of ['createOffer', 'createAnswer', 'setRemoteDescription']) {
    const native = PC[method];
    PC[method] = function (...args) { peers.add(this); return native.apply(this, args); };
  }
  // urun: clients send the camera at their own caps (Jitsi asks 360p of a canvas); the camera's top
  // layer goes at full size and enough bitrate, and keeps its resolution when bandwidth dips.
  function sharpen(sender) {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) return;
    const top = params.encodings.reduce((a, b) => ((b.scaleResolutionDownBy || 1) < (a.scaleResolutionDownBy || 1) ? b : a));
    if (params.degradationPreference === 'maintain-resolution' && (top.scaleResolutionDownBy || 1) === 1 && top.maxBitrate >= CAMERA_BITRATE) return;
    top.scaleResolutionDownBy = 1;
    top.maxBitrate = Math.max(top.maxBitrate || 0, CAMERA_BITRATE);
    params.degradationPreference = 'maintain-resolution';
    sender.setParameters(params).then(() => { stats.sharpened++; }, (e) => { stats.lastError = 'sharpen: ' + String(e && e.message || e); });
  }
  setInterval(() => {
    let cameras = 0, screens = 0;
    for (const pc of peers) {
      if (pc.connectionState === 'closed') { peers.delete(pc); continue; }
      for (const sender of pc.getSenders()) {
        const track = sender.track;
        if (!track || track.kind !== 'video') continue;
        takeOver(sender);
        if (screenTracks.has(track)) screens++;
        else { cameras++; if (mine.has(track)) sharpen(sender); }
      }
    }
    stats.cameraSenders = cameras; stats.screenSenders = screens;
  }, 1000);

  // ---- The camera device, as upstream: a video ask is answered with the camera canvas (the real
  // microphone still answers audio), and a camera is listed for clients that show their camera
  // button only when one exists (Teams).
  if (window.MediaDevices) {
    const nativeGum = MediaDevices.prototype.getUserMedia;
    MediaDevices.prototype.getUserMedia = async function (constraints) {
      if (!constraints || !constraints.video) return nativeGum.call(this, constraints);
      stats.cameraAsks++;
      const stream = constraints.audio ? await nativeGum.call(this, { audio: constraints.audio }).catch(() => new MediaStream()) : new MediaStream();
      stream.addTrack(cameraTrack());
      return stream;
    };
    const nativeEnumerate = MediaDevices.prototype.enumerateDevices;
    MediaDevices.prototype.enumerateDevices = async function () {
      const devices = await nativeEnumerate.call(this);
      if (devices.some((d) => d.kind === 'videoinput')) return devices;
      const camera = { deviceId: 'urun-virtual-camera', kind: 'videoinput', label: 'uRun Virtual Camera', groupId: 'urun-virtual' };
      return [...devices, { ...camera, toJSON: () => camera }];
    };
  }

  // ---- getDisplayMedia: the screen canvas, while the call shares a screen.
  function screenTrack() {
    const track = scrStream.getVideoTracks()[0].clone();
    try { track.contentHint = 'detail'; } catch (e) {}
    const settings = track.getSettings.bind(track);
    track.getSettings = () => ({ ...settings(), width: scr.width, height: scr.height, displaySurface: 'monitor', logicalSurface: true, cursor: 'never' });
    Object.defineProperty(track, 'label', { value: 'screen:0:0' });
    mine.add(track);
    screenTracks.add(track);
    return track;
  }
  if (window.MediaDevices && MediaDevices.prototype.getDisplayMedia) {
    MediaDevices.prototype.getDisplayMedia = async function () {
      stats.displayAsks++;
      if (!screenOn) throw new DOMException('Nothing is shared on the call', 'NotAllowedError');
      return new MediaStream([screenTrack()]);
    };
  }
  // The client hears a share end as its track ending, as when a person stops it from the browser.
  function endScreenTracks() {
    for (const track of screenTracks) {
      if (track.readyState === 'live') { track.stop(); track.dispatchEvent(new Event('ended')); }
    }
    screenTracks.clear();
  }

  // ---- What page-video.ts calls. waitMs: how long a voice played outside the page waits.
  window.${VIDEO_PUSH} = (tag, b64, waitMs) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const now = performance.now();
    if (tag === ${TAG_AVATAR}) {
      stats.avatarUnits++;
      const wait = Math.min(MAX_LEAD_MS, Math.max(0, voiceEnd - now, waitMs || 0));
      stats.leadMs = Math.round(wait); stats.maxLeadMs = Math.max(stats.maxLeadMs, stats.leadMs);
      nextAt = Math.max(nextAt, now + wait);
      decodeAvatar(bytes, nextAt);
    } else if (tag === ${TAG_SCREEN}) {
      stats.screenUnits++;
      decodeScreen(bytes, now);
    }
  };
  window.${AVATAR_ON} = (on) => {
    avatarOn = !!on;
    if (!avatarOn) { for (const frame of queued) frame.close(); queued.length = 0; }
  };
  // On: resolves true once a frame of the screen is drawn (false after waitMs). Off: ends the tracks shared.
  window.${SCREEN_ON} = (on, waitMs) => {
    screenOn = !!on;
    if (!screenOn) {
      if (firstScreen) { firstScreen(false); firstScreen = null; }
      endScreenTracks();
      return Promise.resolve(false);
    }
    const seen = stats.screenFrames;
    const { promise, resolve } = Promise.withResolvers();
    firstScreen = resolve;
    setTimeout(() => { if (firstScreen === resolve) { firstScreen = null; resolve(stats.screenFrames > seen); } }, waitMs || 0);
    return promise;
  };
  window.${VIDEO_STATS} = () => ({ ...stats, avatarOn, screenOn, camera: CAM_W + 'x' + CAM_H, screen: scr.width + 'x' + scr.height });
})()`;
}

/** Upstream's camera buttons: Google Meet, then Teams (which uses both word orders, by version); then Jitsi's (urun). */
const TURN_ON_CAMERA = [
	'button[aria-label="Turn on camera"]',
	'button[aria-label="turn on camera"]',
	'button[aria-label="Включить камеру"]',
	'button[data-tooltip="Turn on camera"]',
	'button[aria-label="Turn on video"]',
	'button[aria-label="turn on video"]',
	'button[aria-label="Turn camera on"]',
	'button[aria-label="turn camera on"]',
	'[role="button"][aria-label="Start camera"]',
	'button[aria-label="start my video" i]',
	'button[aria-label="start sending my video" i]',
].join(", ");
const CAMERA_IS_ON = [
	'button[aria-label="Turn off camera"]',
	'button[aria-label="turn off camera"]',
	'button[aria-label="Выключить камеру"]',
	'button[aria-label="Turn off video"]',
	'button[aria-label="turn off video"]',
	'button[aria-label="Turn camera off"]',
	'button[aria-label="turn camera off"]',
	'[role="button"][aria-label="Stop camera"]',
	'button[aria-label="stop my video" i]',
	'button[aria-label="stop sending my video" i]',
].join(", ");

/** Turns the meeting's camera on, so the canvas is sent: true once the meeting shows it on. */
export async function enableCamera(page: Page, log: (line: string) => void): Promise<boolean> {
	const on = page.locator(CAMERA_IS_ON).first();
	if (await on.isVisible().catch(() => false)) return true;
	// The toolbar hides while the mouse is still; a move brings it back.
	await page.mouse.move(640, 400).catch(() => {});
	try {
		await page.locator(TURN_ON_CAMERA).first().click({ force: true, timeout: 5_000 });
		await on.waitFor({ state: "visible", timeout: 8_000 });
		return true;
	} catch (err) {
		log(`camera did not turn on: ${(err as Error).message.split("\n")[0]}`);
		return false;
	}
}
