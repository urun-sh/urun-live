// The avatar video tap for /urun-live: a child process the extension spawns with `node`,
// so WebRTC (werift) and Opus decoding never run inside omp. It dials the LTX realtime pool the way
// the LTX playground does: the realtime WS is the
// pool hold, `session.media` names the SFU room, and the viewer leg joins it over WebRTC
// (WebTransport off). The room's "video" track (H.264 at the runtime's own resolution and
// 24 fps) passes through untouched: its RTP is put back in sequence order (a retransmitted packet
// takes its place in the frame it was lost from) and reassembled into Annex-B access units, starting
// at the first keyframe. A hole that stays open past REORDER_WAIT_MS is skipped and the units restart
// at the next keyframe.
// Its "audio" track (Opus) is the avatar's own voice, decoded to PCM.
//
//   env    URUN_LTX_KEY (uRun API key), URUN_LTX_URL (wss .../v1/realtime), URUN_LTX_MODEL
//   stdin  JSON lines: {type:"set", patch} writes the room's `controls` doc; {type:"stop"} ends
//   stdout frames: 1 byte kind, 4 bytes big-endian length, payload.
//          kind 4: one Annex-B H.264 access unit. kind 3: PCM16 mono 24 kHz of the avatar's voice.
//          kind 2: one JSON event:
//            {type:"queued", position, depth} | {type:"live"} | {type:"controls", controls}
//            {type:"status", status} | {type:"ended", reason, failed}
//            {type:"viewer", grant:{url, token, gen, room}, expiresAt}: the token a page plays the room
//              with, on join and at each refresh: the play-only viewer token with participant tokens,
//              else the session's own grant (the one browsers join their own LTX sessions with)
// stderr carries logs: the SDK logs to the console, so console output is moved there. Every STATS_MS
// the tap also logs the room's media as it arrived (`ltx-tap media ...`, see mediaStats).
import { format } from "node:util";
import readline from "node:readline";
import WebSocket from "ws";
import { joinRealtimeVideo, parseSessionMedia } from "@urun-sh/openai/realtime-video";
import OpusScript from "opusscript";
import { H264RtpPayload } from "werift";

const KIND_EVENT = 2;
const KIND_PCM = 3;
const KIND_H264 = 4;
/** NAL unit types that open a decodable stream: an IDR slice, or the SPS ahead of one. */
const NAL_IDR = 5;
const NAL_SPS = 7;
/** An access unit closes when the next frame's first packet arrives, one frame (1/24 s) after its
 *  own; the voice waits as long. */
const VIDEO_LAG_MS = 42;
/** A lost packet waits this long for its retransmission (the room answers NACKs, and after one of
 *  its send stalls they land up to about 700 ms late) before the frames behind it go on without it. */
const REORDER_WAIT_MS = 1_000;
/** The bridge's audio rate; Opus decodes to it directly. */
const PCM_RATE = 24_000;
/** The server drops an admitted dial whose client is silent past its liveness deadline (300 s). */
const PRESENCE_MS = 20_000;
/** The server sends session.media right after session.created. */
const MEDIA_WAIT_MS = 10_000;
/** A media join that fails before the first frame (a WebRTC setup that never comes up) dials again. */
const MAX_REDIALS = 2;
/** How often the tap logs the media it received. */
const STATS_MS = 5_000;
/** H.264 RTP timestamps tick at 90 kHz. */
const RTP_VIDEO_TICKS_PER_MS = 90;

const key = process.env.URUN_LTX_KEY ?? "";
const url = process.env.URUN_LTX_URL ?? "";
const model = process.env.URUN_LTX_MODEL || "ltx-realtime:nvfp4";

const out = process.stdout;
for (const level of ["log", "info", "debug", "warn", "error"]) {
	console[level] = (...args) => process.stderr.write(`${format(...args)}\n`);
}
let ended = false;

function emit(kind, payload) {
	if (ended && kind !== KIND_EVENT) return;
	const header = Buffer.alloc(5);
	header.writeUInt8(kind, 0);
	header.writeUInt32BE(payload.length, 1);
	out.write(header);
	out.write(payload);
}

/** Hands a track's RTP packets to `release` in sequence order. A hole still open after
 *  REORDER_WAIT_MS is skipped (`skipped` runs first); a packet behind the release point is dropped. */
function inSequence(release, skipped) {
	const held = new Map();
	let next;
	let waitingFor;
	let timer;
	const extend = seq => {
		let extended = (next & ~0xffff) | seq;
		if (extended < next - 0x8000) extended += 0x10000;
		else if (extended > next + 0x8000) extended -= 0x10000;
		return extended;
	};
	const drain = () => {
		while (held.has(next)) {
			const rtp = held.get(next);
			held.delete(next);
			next += 1;
			release(rtp);
		}
		if (!held.size) {
			clearTimeout(timer);
			timer = undefined;
		} else if (!timer || waitingFor !== next) {
			clearTimeout(timer);
			waitingFor = next;
			timer = setTimeout(skip, REORDER_WAIT_MS);
		}
	};
	const skip = () => {
		timer = undefined;
		next = Math.min(...held.keys());
		skipped();
		drain();
	};
	return {
		push(rtp) {
			const seq = next === undefined ? rtp.header.sequenceNumber : extend(rtp.header.sequenceNumber);
			next ??= seq;
			if (seq < next || held.has(seq)) return;
			held.set(seq, rtp);
			drain();
		},
		stop() {
			clearTimeout(timer);
			held.clear();
		},
	};
}
const event = value => emit(KIND_EVENT, Buffer.from(JSON.stringify(value)));

let ws;
let video;
let presence;
let mediaTimer;
let lastError = null;

function finish(reason, failed) {
	if (ended) return;
	event({ type: "ended", reason, failed });
	ended = true;
	clearInterval(presence);
	clearTimeout(mediaTimer);
	try {
		video?.disconnect();
	} catch {}
	if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) ws.close(1000, "client stop");
	out.end(() => process.exit(0));
	setTimeout(() => process.exit(0), 2_000).unref();
}

/** Whether an Annex-B access unit opens a decodable stream: an IDR slice with its SPS (LTX sends
 *  parameter sets with every IDR). The tail of an IDR whose first packets were lost has no SPS. */
function isKeyframe(accessUnit) {
	let idr = false;
	let sps = false;
	for (let i = 0; i + 3 < accessUnit.length; i++) {
		if (accessUnit[i] !== 0 || accessUnit[i + 1] !== 0 || accessUnit[i + 2] !== 1) continue;
		const type = accessUnit[i + 3] & 0x1f;
		idr ||= type === NAL_IDR;
		sps ||= type === NAL_SPS;
	}
	return idr && sps;
}

/** Counts one leg's media as it reaches the tap and logs it every STATS_MS, so a stutter can be
 *  placed. src_fps is the frame rate in the frames' own RTP timestamps (what LTX produced); rx_fps is
 *  the rate their first packets reached the tap. jitter_ms is the mean |arrival gap - RTP gap|, which
 *  only the path between the room and the tap adds. gap_p95_ms and gap_max_ms are arrival gaps,
 *  holes are packets never retransmitted in time, undecodable the frames dropped up to the next
 *  keyframe, audio_pps the Opus packets (50 per second while the avatar speaks). */
function mediaStats(room) {
	let since = performance.now();
	let gaps = [];
	let frames = 0;
	let rtpMs = 0;
	let deviationMs = 0;
	let bytes = 0;
	let holes = 0;
	let undecodable = 0;
	let audio = 0;
	let lastAt;
	let lastTimestamp;
	return {
		packet(rtp) {
			bytes += rtp.payload.length;
		},
		frameStart(timestamp) {
			const now = performance.now();
			if (lastTimestamp !== undefined) {
				// Unsigned 32-bit difference: the timestamp wraps.
				const rtpGap = ((timestamp - lastTimestamp) >>> 0) / RTP_VIDEO_TICKS_PER_MS;
				const gap = now - lastAt;
				gaps.push(gap);
				rtpMs += rtpGap;
				deviationMs += Math.abs(gap - rtpGap);
			}
			frames += 1;
			lastAt = now;
			lastTimestamp = timestamp;
		},
		hole() {
			holes += 1;
		},
		undecodable() {
			undecodable += 1;
		},
		audio() {
			audio += 1;
		},
		log() {
			const now = performance.now();
			const seconds = (now - since) / 1000;
			gaps.sort((a, b) => a - b);
			const round = value => Math.round(value * 10) / 10;
			const fields = {
				room,
				rx_fps: round(frames / seconds),
				src_fps: rtpMs > 0 ? round((gaps.length * 1000) / rtpMs) : 0,
				jitter_ms: gaps.length ? round(deviationMs / gaps.length) : 0,
				gap_p95_ms: gaps.length ? Math.round(gaps[Math.floor(gaps.length * 0.95)]) : 0,
				gap_max_ms: gaps.length ? Math.round(gaps[gaps.length - 1]) : 0,
				holes,
				undecodable,
				kbps: Math.round((bytes * 8) / 1000 / seconds),
				audio_pps: round(audio / seconds),
			};
			console.info(`ltx-tap media ${new Date().toISOString()} ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(" ")}`);
			since = now;
			gaps = [];
			frames = rtpMs = deviationMs = bytes = holes = undecodable = audio = 0;
		},
	};
}

function join(grant) {
	const joined = joinRealtimeVideo(grant, { orgId: "" });
	video = joined;
	// WebRTC only, as the playground: claim the negotiation before attachGrant's default.
	video.session.negotiateMediaTransport({ allowWebTransport: false });
	video.session.onPhase(phase => {
		if (video !== joined) return;
		if (phase.name === "live") event({ type: "live" });
		else if (phase.name === "error" || phase.name === "unavailable") {
			const reason = `media ${phase.name}: ${phase.error?.reason ?? phase.reason ?? "no reason given"}`;
			if (!framed && redials < MAX_REDIALS) redial(reason);
			else finish(reason, true);
		}
	});
	const controls = video.doc("controls");
	event({ type: "controls", controls: controls.get() });
	video.doc("status").onChange(status => {
		if (video === joined) event({ type: "status", status });
	});
	let unsubscribe;
	const stats = mediaStats(grant.room);
	const statsTimer = setInterval(() => {
		if (video === joined) stats.log();
		else clearInterval(statsTimer);
	}, STATS_MS);
	statsTimer.unref();
	video.stream("video").on("track", track => {
		unsubscribe?.();
		unsubscribe = undefined;
		if (!track || track.kind !== "video") return;
		let fragment;
		let nals = [];
		let timestamp;
		let keyed = false;
		// One access unit per RTP timestamp, closed by the next frame's first packet: the room's marker
		// bit sometimes falls mid-frame, and a frame cut in two shows as two broken ones.
		const flush = () => {
			const accessUnit = nals.length === 1 ? nals[0] : Buffer.concat(nals);
			nals = [];
			if (!accessUnit.length || video !== joined) return;
			keyed ||= isKeyframe(accessUnit);
			if (!keyed) {
				stats.undecodable();
				return;
			}
			emit(KIND_H264, accessUnit);
			framed = true;
		};
		const packets = inSequence(
			rtp => {
				stats.packet(rtp);
				if (rtp.header.timestamp !== timestamp) stats.frameStart(rtp.header.timestamp);
				if (timestamp !== undefined && rtp.header.timestamp !== timestamp && nals.length) flush();
				timestamp = rtp.header.timestamp;
				const nal = H264RtpPayload.deSerialize(rtp.payload, fragment);
				fragment = nal.fragment;
				if (nal.payload?.length) nals.push(nal.payload);
			},
			() => {
				stats.hole();
				// The frame the hole is in, and every one after it up to a keyframe, cannot decode.
				nals = [];
				fragment = undefined;
				keyed = false;
			},
		);
		const subscription = track.onReceiveRtp.subscribe(rtp => packets.push(rtp));
		unsubscribe = () => {
			subscription.unSubscribe();
			packets.stop();
		};
	});
	let unsubscribeAudio;
	video.stream("audio").on("track", track => {
		unsubscribeAudio?.();
		unsubscribeAudio = undefined;
		if (!track || track.kind !== "audio") return;
		const decoder = new OpusScript(PCM_RATE, 1, OpusScript.Application.AUDIO);
		const subscription = track.onReceiveRtp.subscribe(rtp => {
			if (video !== joined || !rtp.payload.length) return;
			stats.audio();
			let pcm;
			try {
				pcm = decoder.decode(rtp.payload);
			} catch (error) {
				console.warn(`opus packet dropped: ${error.message}`);
				return;
			}
			// Timers of one duration fire in order, so the voice keeps its sequence.
			setTimeout(() => emit(KIND_PCM, pcm), VIDEO_LAG_MS);
		});
		unsubscribeAudio = () => {
			subscription.unSubscribe();
			decoder.delete();
		};
	});
	return controls;
}

let controls;
/** Every control written so far, merged: a redial's fresh runtime gets the current look in one write. */
let desired = {};
let framed = false;
let redials = 0;

function redial(reason) {
	redials += 1;
	console.error(`ltx-tap: ${reason}; dialing again (${redials}/${MAX_REDIALS})`);
	clearTimeout(mediaTimer);
	try {
		video?.disconnect();
	} catch {}
	video = undefined;
	controls = undefined;
	ws.removeAllListeners();
	ws.on("error", () => {});
	ws.close(1000, "redial");
	dial();
}

function dial() {
	ws = new WebSocket(`${url}?model=${encodeURIComponent(model)}`, { headers: { Authorization: `Bearer ${key}` } });
	ws.on("message", raw => {
		let frame;
		try {
			frame = JSON.parse(String(raw));
		} catch {
			return;
		}
		if (ended || typeof frame?.type !== "string") return;
		if (frame.type === "session.queued") {
			event({ type: "queued", position: frame.position ?? null, depth: frame.depth ?? null });
		} else if (frame.type === "session.created") {
			presence ??= setInterval(() => {
				if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "session.presence" }));
			}, PRESENCE_MS);
			if (!controls) mediaTimer = setTimeout(() => finish("the LTX runtime sent no media grant (session.media)", true), MEDIA_WAIT_MS);
		} else if (frame.type === "session.media") {
			const grant = parseSessionMedia(frame);
			if (!grant) return;
			if (!controls) {
				clearTimeout(mediaTimer);
				controls = join(grant);
				if (Object.keys(desired).length) controls.set(desired);
			} else {
				// With short-lived participant tokens the server re-sends session.media at each token's
				// half-life: the leg's next redial presents the fresh token.
				try {
					video.session.refreshGrant(grant);
				} catch (error) {
					console.warn(`ltx-tap: token refresh refused: ${error.message}`);
				}
			}
			// The session's own grant is the fallback until every region issues participant tokens (the
			// page then always gets the viewer token).
			const viewerToken = frame.sfu.viewer_token;
			const pageToken = typeof viewerToken === "string" && viewerToken ? viewerToken : grant.token;
			event({ type: "viewer", grant: { ...grant, token: pageToken }, expiresAt: frame.sfu.expires_at ?? null });
		} else if (frame.type === "error") {
			lastError = frame.error?.message ?? frame.message ?? JSON.stringify(frame);
			if (frame.error?.code === "session_time_limit") finish("the LTX session reached its time limit", false);
		}
	});
	ws.on("close", (code, reason) => {
		if (ended) return;
		// A server that bounds the wait ends an unadmitted dial with queue_timeout: stay in line.
		if (!controls && code === 4000 && String(reason).startsWith("queue_timeout")) {
			dial();
			return;
		}
		finish(`${lastError ?? "the LTX realtime socket closed"} (close ${code}${reason?.length ? `: ${reason}` : ""})`, lastError !== null || !controls);
	});
	ws.on("error", error => {
		lastError ??= error.message;
	});
}

if (!key || !url) {
	event({ type: "ended", reason: "URUN_LTX_KEY and URUN_LTX_URL are required", failed: true });
	process.exit(2);
}
dial();

readline.createInterface({ input: process.stdin }).on("line", line => {
	let command;
	try {
		command = JSON.parse(line);
	} catch {
		return;
	}
	if (command?.type === "set" && command.patch && typeof command.patch === "object") {
		desired = { ...desired, ...command.patch };
		controls?.set(command.patch);
	} else if (command?.type === "stop") finish("stopped", false);
});
process.stdin.on("end", () => finish("stopped", false));
process.on("SIGTERM", () => finish("stopped", false));
