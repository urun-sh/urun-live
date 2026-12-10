// The call's shared screen, published straight into the voice session's SFU room: a child process
// the extension spawns with `node`, so WebRTC (werift) never runs inside omp. It joins the room the
// GPT-Live session's `session.media` names, with the dialer's own token (the agent token with
// participant tokens, which may publish video into the room; else the session grant), over WebRTC,
// and publishes the screen as the room's "screen" stream (core's `publishVideo`: down into the
// room, so the caller's page receives it like the runtime's video, and the runtime never does).
// The access units come from the extension's own encoder (screen.ts): H.264 baseline, untouched,
// packetized here and stamped with their arrival time.
//
//   stdin  frames: 1 byte kind, 4 bytes big-endian length, payload.
//          kind 2: one JSON command: {type:"grant", grant:{url, token, gen, room}} joins that room,
//            or hands the joined room its fresh token; a grant for another room moves there.
//            {type:"stop"} ends.
//          kind 4: one Annex-B H.264 access unit of the screen.
//   stdout JSON lines: {type:"ended", reason, failed}, once.
// stderr carries logs: the SDK logs to the console, so console output is moved there. Once the
// screen publishes it logs `screen-pub live`, then every STATS_MS what it sent (`screen-pub media ...`).
import { format } from "node:util";
import { joinRealtimeVideo } from "@urun-sh/openai/realtime-video";
import { MediaStreamTrack } from "werift";
import { packetize } from "./h264-rtp.mjs";

const KIND_COMMAND = 2;
const KIND_H264 = 4;
/** The room's stream the screen publishes as; the page plays this name. */
const STREAM = "screen";
const STATS_MS = 5_000;
/** H.264 RTP timestamps tick at 90 kHz. */
const RTP_TICKS_PER_MS = 90;

for (const level of ["log", "info", "debug", "warn", "error"]) {
	console[level] = (...args) => process.stderr.write(`${format(...args)}\n`);
}

let ended = false;
/** The joined room: its leg, its grant and the track the screen feeds. */
let joined;
let sequenceNumber = 0;
let stats = { units: 0, packets: 0, bytes: 0 };

const event = value => process.stdout.write(`${JSON.stringify(value)}\n`);

function leave() {
	const room = joined;
	joined = undefined;
	try {
		room?.track.stop();
		room?.video.disconnect();
	} catch {}
}

function finish(reason, failed) {
	if (ended) return;
	ended = true;
	event({ type: "ended", reason, failed });
	leave();
	process.stdout.end(() => process.exit(0));
	setTimeout(() => process.exit(0), 2_000).unref();
}

function join(grant) {
	const video = joinRealtimeVideo(grant, { orgId: "" });
	// WebRTC only: the screen rides the room's send transport.
	video.session.negotiateMediaTransport({ allowWebTransport: false });
	const track = new MediaStreamTrack({ kind: "video" });
	const room = { video, grant, track, live: false };
	joined = room;
	video.session.onPhase(phase => {
		if (joined !== room) return;
		if (phase.name === "error" || phase.name === "unavailable") {
			finish(`room ${phase.name}: ${phase.error?.reason ?? phase.reason ?? "no reason given"}`, true);
		}
	});
	video
		.stream(STREAM)
		.publishVideo(track)
		.then(
			() => {
				if (joined !== room) return;
				room.live = true;
				console.info(`screen-pub live room=${grant.room}`);
			},
			error => {
				if (joined === room) finish(`publishing the screen failed: ${error?.message ?? error}`, true);
			},
		);
}

function onGrant(grant) {
	if (!grant || typeof grant.url !== "string" || typeof grant.token !== "string" || typeof grant.room !== "string" || !Number.isInteger(grant.gen)) return;
	if (joined && joined.grant.room === grant.room && joined.grant.url === grant.url && joined.grant.gen === grant.gen) {
		// The same room's fresh token: the leg's next redial presents it.
		try {
			joined.video.session.refreshGrant(grant);
			joined.grant = grant;
		} catch (error) {
			console.warn(`screen-pub: token refresh refused: ${error.message}`);
		}
		return;
	}
	leave();
	join(grant);
}

function onAccessUnit(accessUnit) {
	if (!joined?.live) return;
	const packets = packetize(accessUnit, { timestamp: Math.round(performance.now() * RTP_TICKS_PER_MS), sequenceNumber });
	sequenceNumber = (sequenceNumber + packets.length) & 0xffff;
	for (const packet of packets) {
		joined.track.writeRtp(packet);
		stats.bytes += packet.length;
	}
	stats.units += 1;
	stats.packets += packets.length;
}

const statsTimer = setInterval(() => {
	if (!joined?.live) return;
	const seconds = STATS_MS / 1000;
	console.info(`screen-pub media ${new Date().toISOString()} room=${joined.grant.room} fps=${Math.round((stats.units / seconds) * 10) / 10} pps=${Math.round(stats.packets / seconds)} kbps=${Math.round((stats.bytes * 8) / 1000 / seconds)}`);
	stats = { units: 0, packets: 0, bytes: 0 };
}, STATS_MS);
statsTimer.unref();

let pending = Buffer.alloc(0);
process.stdin.on("data", chunk => {
	pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
	while (pending.length >= 5) {
		const length = pending.readUInt32BE(1);
		if (pending.length < 5 + length) return;
		const kind = pending[0];
		const body = pending.subarray(5, 5 + length);
		pending = pending.subarray(5 + length);
		if (ended) return;
		if (kind === KIND_H264) onAccessUnit(body);
		else if (kind === KIND_COMMAND) {
			let command;
			try {
				command = JSON.parse(body.toString("utf8"));
			} catch {
				continue;
			}
			if (command?.type === "grant") onGrant(command.grant);
			else if (command?.type === "stop") finish("stopped", false);
		}
	}
});
process.stdin.on("end", () => finish("stopped", false));
process.on("SIGTERM", () => finish("stopped", false));
