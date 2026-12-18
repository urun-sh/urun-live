/**
 * The meeting page's camera and shared screen, installed before any page script runs, after the
 * voice script (page-media.ts) and shared by every driver. No Xvfb and no capture device: the call's
 * H.264 (bridge tag 1, the avatar; tag 2, the shared screen) is decoded in the page with WebCodecs
 * onto two canvases, and their captureStream() tracks are what the meeting sends.
 *   Camera: every video track the page puts on a sender (Chromium's fake camera, or whatever Meet
 *   made of it) is swapped for a clone of the camera canvas's track. The canvas shows the avatar
 *   while it runs, else a card with the bot's name that keeps moving: a still canvas is sent at a
 *   frame or two a second, which receivers grade as a poor connection.
 *   Lips: each avatar frame is drawn when the voice that came with it plays. The voice script plays
 *   PCM on a gap-free timeline, so a chunk may wait behind the one before; the wait of the last
 *   chunk is the wait of the frames that arrive with it.
 *   Screen: getDisplayMedia answers with a clone of the screen canvas's track (only while the call
 *   shares a screen), so the client's own "Share screen" presents it; the canvas takes the source's size.
 * The room pushes access units with VIDEO_PUSH and follows the call with AVATAR_ON and SCREEN_ON.
 */
import type { CdpTab } from "./cdp";
import type { JoinDriver } from "./driver";
import { FLUSH, SPEAK } from "./page-media";

/** Bridge binary tags from the call, once it acks the room's `media` ask (bridge-audio.ts). */
export const TAG_PCM = 0;
export const TAG_AVATAR = 1;
export const TAG_SCREEN = 2;
/** The room's ask, sent when the call's bridge opens: H.264 video and tagged binary frames. */
export const MEDIA_ASK = JSON.stringify({ type: "media", video: "h264" });

export const VIDEO_PUSH = "__urunJoinVideo";
export const AVATAR_ON = "__urunJoinAvatar";
export const SCREEN_ON = "__urunJoinScreen";
export const VIDEO_STATS = "__urunJoinVideoStats";

export const CAMERA_WIDTH = 1280;
export const CAMERA_HEIGHT = 720;
/** Avatar units unanswered by the page past this mean the pipe is behind: drop to the next keyframe. */
const MAX_AVATAR_IN_FLIGHT = 12;
/** The screen at 15 fps: about 2 s behind. */
const MAX_SCREEN_IN_FLIGHT = 30;
/** The first screen frame is waited for this long before presenting, so a presentation never opens black. */
const FIRST_SCREEN_FRAME_MS = 5_000;

/** True when the Annex-B access unit `unit` holds an IDR slice (NAL type 5). */
export function isKeyframe(unit: Uint8Array): boolean {
	for (let i = 0; i + 3 < unit.length; i++) {
		if (unit[i] === 0 && unit[i + 1] === 0 && unit[i + 2] === 1 && (unit[i + 3] & 0x1f) === 5) return true;
	}
	return false;
}

/** The page script for a bot called `name` (the card's text). */
export function pageVideoScript(name: string): string {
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
  const stats = { avatarUnits: 0, avatarFrames: 0, avatarDrawn: 0, screenUnits: 0, screenFrames: 0, decodeErrors: 0, lastError: '',
    cameraSwaps: 0, displayAsks: 0, cameraSenders: 0, screenSenders: 0, leadMs: 0, maxLeadMs: 0, dropped: 0, lateFrames: 0, skipped: 0, codecs: {} };

  // ---- H.264 Annex B: which NAL types an access unit holds, and its SPS.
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
    try { track.contentHint = 'motion'; } catch (e) {}
    mine.add(track);
    return track;
  }
  const nativeReplace = RTCRtpSender.prototype.replaceTrack;
  function takeOver(sender) {
    const track = sender && sender.track;
    if (!track || track.kind !== 'video' || mine.has(track)) return;
    stats.cameraSwaps++;
    nativeReplace.call(sender, cameraTrack()).catch(() => {});
  }
  RTCRtpSender.prototype.replaceTrack = function (track) {
    if (track && track.kind === 'video' && !mine.has(track)) { stats.cameraSwaps++; return nativeReplace.call(this, cameraTrack()); }
    return nativeReplace.call(this, track);
  };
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
  setInterval(() => {
    let cameras = 0, screens = 0;
    for (const pc of peers) {
      if (pc.connectionState === 'closed') { peers.delete(pc); continue; }
      for (const sender of pc.getSenders()) {
        const track = sender.track;
        if (!track || track.kind !== 'video') continue;
        takeOver(sender);
        if (screenTracks.has(track)) screens++; else cameras++;
      }
    }
    stats.cameraSenders = cameras; stats.screenSenders = screens;
  }, 1000);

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

  // ---- What the room calls.
  window.${VIDEO_PUSH} = (tag, b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const now = performance.now();
    if (tag === ${TAG_AVATAR}) {
      stats.avatarUnits++;
      const wait = Math.min(MAX_LEAD_MS, Math.max(0, voiceEnd - now));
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

/**
 * The room's side of the page's video: access units from the call go to the page in order (dropped
 * to the next keyframe while the browser's pipe is behind, so voice is never late behind video),
 * and the call's avatar and screen state drive the card and the meeting's presentation.
 */
export class PageVideo {
	#avatarOn = false;
	#screenOn = false;
	#presenting = false;
	/** Presentation changes one at a time, in the order the call asked. */
	#screenChain: Promise<void> = Promise.resolve();
	readonly #inFlight = { [TAG_AVATAR]: 0, [TAG_SCREEN]: 0 };
	readonly #waitKey = { [TAG_AVATAR]: false, [TAG_SCREEN]: false };
	dropped = 0;

	constructor(
		private readonly tab: CdpTab,
		private readonly driver: JoinDriver,
		private readonly log: (line: string) => void,
	) {}

	/** Turns the meeting camera on (it shows the card until the avatar runs). */
	async startCamera(): Promise<void> {
		if (!this.driver.cameraOn) return;
		const on = await this.driver.cameraOn(this.tab).catch(() => false);
		this.log(on ? "camera on" : "camera did not turn on; the meeting sees no video from me");
	}

	/** One access unit from the call, tagged TAG_AVATAR or TAG_SCREEN. */
	push(tag: number, unit: Uint8Array): void {
		if (tag !== TAG_AVATAR && tag !== TAG_SCREEN) return;
		const limit = tag === TAG_AVATAR ? MAX_AVATAR_IN_FLIGHT : MAX_SCREEN_IN_FLIGHT;
		if (this.#waitKey[tag] || this.#inFlight[tag] >= limit) {
			if (!isKeyframe(unit) || this.#inFlight[tag] >= limit) {
				this.#waitKey[tag] = true;
				this.dropped++;
				return;
			}
			this.#waitKey[tag] = false;
		}
		this.#inFlight[tag]++;
		const done = () => {
			this.#inFlight[tag]--;
		};
		this.tab
			.send("Runtime.evaluate", { expression: `window.${VIDEO_PUSH}(${tag},${JSON.stringify(Buffer.from(unit).toString("base64"))})` })
			.then(done, done);
	}

	/** A JSON frame from the call: `state` (botVideo) and `screen` (on) matter here. */
	fromCall(frame: Record<string, unknown>): void {
		if (frame.type === "state" && (frame.botVideo === "on" || frame.botVideo === "off")) {
			const on = frame.botVideo === "on";
			if (on === this.#avatarOn) return;
			this.#avatarOn = on;
			this.log(`avatar ${on ? "on" : "off"}`);
			void this.tab.evaluate(`window.${AVATAR_ON}(${on})`).catch(() => {});
		} else if (frame.type === "screen" && typeof frame.on === "boolean") {
			if (frame.on === this.#screenOn) return;
			this.#screenOn = frame.on;
			this.#screenChain = this.#screenChain.then(() => this.#present()).catch(() => {});
		}
	}

	/** Brings the meeting's presentation to the call's latest screen state. */
	async #present(): Promise<void> {
		const want = this.#screenOn;
		if (want === this.#presenting) return;
		if (want) {
			const drawn = await this.tab.evaluate<boolean>(`window.${SCREEN_ON}(true, ${FIRST_SCREEN_FRAME_MS})`);
			if (!this.#screenOn) return;
			if (!drawn) this.log("presenting before the screen's first frame arrived");
			const started = this.driver.startPresenting ? await this.driver.startPresenting(this.tab).catch(() => false) : false;
			this.#presenting = started;
			this.log(started ? "presenting the shared screen" : "could not start presenting the shared screen");
		} else {
			if (this.driver.stopPresenting) await this.driver.stopPresenting(this.tab).catch(() => false);
			await this.tab.evaluate(`window.${SCREEN_ON}(false)`).catch(() => {});
			this.#presenting = false;
			this.log("stopped presenting");
		}
		// The call may have changed its mind while the meeting's UI was being worked.
		if (this.#screenOn !== this.#presenting) await this.#present();
	}
}
