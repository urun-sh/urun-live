/**
 * A call over a bridge WebSocket instead of a local microphone/speaker: a call host pipes a call
 * page's audio to this loopback socket. Bridge schema v2: every media stream rides the page's
 * WebRTC leg at the host, never JSON. The host asks
 * `media {video:"h264", camera?:"h264"}` when the call attaches, and the ack names what this side
 * takes. Until the ack, binary frames are untagged PCM16 mono 24 kHz both ways; after it binary
 * frames to the host carry a tag byte: 0 PCM, 1 one Annex-B H.264 access unit of the avatar, 2 one of the
 * bot's shared screen. With camera, the host sends `media-tags`, and its binary frames after it carry a
 * tag byte too: 0 the caller's mic PCM, 4 one access unit of the caller's camera (decoded here to
 * stills for the model). A page with no WebRTC leg sends its camera as `camera {mime:"image/jpeg",
 * data}` stills instead (base64, small enough for the host to pass). Every other frame is JSON text,
 * and an unknown type is ignored.
 *   in:  mute {muted} | video-enable {who, on} | voice {voice} | media {video:"h264", camera?} |
 *        camera {mime:"image/jpeg", data} |
 *        media-tags | share {target:"browser"|"computer", on} | control {human} |
 *        input {kind, ...} (human-input.ts) | chat {id?, text} | avatar-direct {room, on} |
 *        screen-direct {room, on} | voice-direct {room, on} | stop |
 *        agent {action:"pause"|"resume"|"stop"} | tab {id} | handoff-done |
 *        create {on} | create-play {id} | create-edit {version, op} | create-export {aspect}
 *   out: status | ready {sessionId} | transcript {who, text} |
 *        state {mic, camera, botVideo} | voices {voices: [{id, label, hint?}], voice} |
 *        share {browser, computer} | screen {on, title, source} | control {human, source?} |
 *        media {video:"h264", camera?:"h264"} | chat {who, id?, text} | ended {reason} |
 *        agent {state:"idle"|"working"|"paused"} | activity {kind:"step"|"action", text} |
 *        pointer {x, y, click} (0-1 of the shared browser's viewport) | tabs {tabs: [{id, title, url}], shown?, back, forward} |
 *        handoff {on, reason?} | avatar {url, token, gen, room, expiresAt} | avatar-voice {on} |
 *        room {url, token, gen, room, expiresAt} | session-voice {on} |
 *        timeline {on, version, title, clips, program, overlays, exports, seconds} |
 *        clip-data {id, kind:"clip"|"export", seq, last, b64} | create-refused {version, reason}
 * `voices` follows `ready` and answers every `voice` pick with the voice now speaking. `control`
 * {human:true} is the caller taking the shared screen (the agent's browser and computer pause), and
 * {human:false} giving it back; the bot answers each, and sends {human:false} after `ready`, so the
 * page shows who drives. Input counts only while the caller has control. `chat` in is the caller's
 * typed message; the bot echoes it as `chat {who:"you", id}` (delivered) and posts its own as
 * `chat {who:"bot"}`, so the bot's frames are the call's whole chat, as `transcript` is its speech.
 * `agent`, `activity`, `pointer`, `tabs` and `handoff` drive the stage's agent controls, action log,
 * cursor, tab strip and take-over banner; `handoff-done` is the caller's Done on that banner.
 * Avatar direct: `avatar` hands the page a token for the avatar's SFU room (play-only with participant
 * tokens, else the session's grant), after `ready` and again at each token refresh or new room. A page that
 * plays the room itself answers `avatar-direct {room, on:true}`; from then the avatar's video and
 * voice for that room stop riding the bridge, and `avatar-voice {on}` mutes and unmutes the room's
 * voice on the page (off at a barge-in, on at the next reply). `avatar-direct {on:false}` (the page's
 * join failed or ended) puts them back on the bridge. A page that ignores `avatar` changes nothing.
 * Screen direct: `room` hands the page a token for the voice session's own SFU room (play-only with
 * participant tokens, else the session's grant), after `ready` and again at each token refresh or
 * new room (a voice pick starts a new session). While a share is on, the bot publishes the shared
 * screen into that room as its "screen" stream. A page that plays it answers `screen-direct {room,
 * on:true}`; from then the screen stops riding the bridge, until `screen-direct {on:false}`. A page
 * that ignores `room` changes nothing.
 * Voice direct: the page's leg in that room also publishes the caller's mic there and receives the
 * session's own voice. Once both run it answers `voice-direct {room, on:true}`; from then the bridge
 * carries neither (the session hears the room's mic, and its voice skips the bridge), and
 * `session-voice {on}` says whether the page plays the room's voice (off while the avatar's own
 * voice speaks for the session). `voice-direct {on:false}` puts both back on the bridge.
 * Create mode (`create/session.ts`): `create {on}` is the caller's Create toggle; omp answers with
 * `timeline`, the whole workspace, sent again after every change (clips with state "recording",
 * "ready" or "failed", seconds, in, out and a thumb data URL; `program` the clip ids in order).
 * `create-play {id}` asks for a ready clip's or export's mp4, which comes as `clip-data` frames of at
 * most 160 KiB before base64 (the call host may close the bridge on a frame over 256 KiB), `last` on
 * the final one. `create-edit` carries the `version` the page saw and one op ({kind:"move", clip, to} |
 * {kind:"trim", clip, in, out} | {kind:"delete", clip}); a stale version or a bad op is answered
 * with `create-refused`, then a fresh `timeline`.
 * `create-export {aspect:"16:9"|"1:1"|"9:16"}` renders the program to an mp4.
 */
import type { AvatarViewerGrant } from "./avatar-video";
import type { CreateFrame } from "./create/session";
import { type Aspect, type EditOp, isAspect, parseEditOp } from "./create/workspace";
import { type HumanInput, parseHumanInput } from "./human-input";
import type { RoomGrant } from "./protocol";
import type { BrowserHistory, BrowserTab } from "./screen";
import type { VoiceOption } from "./voices";

/** The host waits for the bridge; we refuse to wait longer than this for the socket to open. */
const OPEN_TIMEOUT_MS = 10_000;
/** Bot video is dropped while this much is still queued on the socket (about 2 s of the avatar). */
const MAX_VIDEO_BACKLOG = 2 * 1024 * 1024;
const TAG_PCM = Uint8Array.of(0);
const TAG_H264 = Uint8Array.of(1);
const TAG_SCREEN = Uint8Array.of(2);
const TAG_IN_PCM = 0;
const TAG_IN_CAMERA = 4;
/** A chat message's cap, either way (the page's too): a long paste is cut, never refused. */
export const CHAT_MAX_CHARS = 4_000;

/** What the host's `media` ask offers beyond H.264 video. */
export interface MediaAsk {
	/** The caller's camera can come as H.264 access units. */
	camera: boolean;
}

export interface CallState {
	mic: "on" | "muted";
	camera: "on" | "off";
	botVideo: "on" | "off";
}

export interface BridgeHandlers {
	/** Browser mic audio, any length. */
	onAudio(pcm: Uint8Array): void;
	onMute(muted: boolean): void;
	/** One Annex-B H.264 access unit of the caller's camera. */
	onCamera(accessUnit: Uint8Array): void;
	/** One still of the caller's camera: base64 JPEG. */
	onCameraStill(data: string): void;
	/** `you`: the caller's camera turned on or off. `bot`: the caller asks for the bot's video on or off. */
	onVideoEnable(who: "you" | "bot", on: boolean): void;
	/** The caller picked the bot's voice (an id from the `voices` frame). */
	onVoice(voice: string): void;
	/** The host asks for H.264 video and tagged binary frames; answer with `ackMedia`. */
	onMedia(ask: MediaAsk): void;
	/** The caller turned the shared browser or the call desktop on or off. */
	onShare(target: ShareTarget, on: boolean): void;
	/** The caller takes control of the shared screen (true) or gives it back (false). */
	onControl(human: boolean): void;
	/** The caller's pointer, wheel, key or text on the shared screen. */
	onInput(input: HumanInput): void;
	/** The caller's chat message; `id` is the page's, echoed back when it is delivered. */
	onChat(text: string, id: string | undefined): void;
	/** The page plays the avatar's room `room` itself (true), or stopped or failed to (false). */
	onAvatarDirect(room: string, on: boolean): void;
	/** The page plays the shared screen from the voice session's room `room` itself (true), or stopped or failed to (false). */
	onScreenDirect(room: string, on: boolean): void;
	/** The page sends the mic and plays the session's voice through the voice session's room `room` (true), or stopped (false). */
	onVoiceDirect(room: string, on: boolean): void;
	onStop(): void;
	/** The caller pressed Pause, Resume or Stop on the agent. */
	onAgentControl(action: AgentControl): void;
	/** The caller picked a tab of the shared browser to watch. */
	onTab(id: string): void;
	/** The caller finished the step the agent handed them (Done on the take-over banner). */
	onHandoffDone(): void;
	/** A Create mode frame from the page. */
	onCreate(frame: CreateIn): void;
	/** The socket closed (either side); not called after a local `end()`. */
	onClose(): void;
}

export type CreateIn =
	| { type: "create"; on: boolean }
	| { type: "create-play"; id: string }
	| { type: "create-edit"; version: number; op: EditOp }
	| { type: "create-export"; aspect: Aspect };

export type AgentControl = "pause" | "resume" | "stop";
export type AgentState = "idle" | "working" | "paused";

export type ShareTarget = "browser" | "computer";

/** What the call shares: the call's Chromium, and the call desktop (omp's computer helpers). */
export interface ShareState {
	browser: boolean;
	computer: boolean;
}

export type BridgeEvent =
	| { type: "ready"; sessionId: string }
	| { type: "transcript"; who: "you" | "bot"; text: string }
	| { type: "status"; text: string }
	| ({ type: "state" } & CallState)
	| { type: "voices"; voices: readonly VoiceOption[]; voice: string }
	| { type: "media"; video: "h264"; camera?: "h264" }
	| ({ type: "share" } & ShareState)
	| { type: "screen"; on: boolean; title: string; source: "browser" | "desktop" }
	| { type: "control"; human: boolean; source?: "browser" | "desktop" }
	| { type: "chat"; who: "you" | "bot"; id?: string; text: string }
	| { type: "agent"; state: AgentState }
	| { type: "activity"; kind: "step" | "action"; text: string }
	| { type: "pointer"; x: number; y: number; click: boolean }
	| ({ type: "tabs"; tabs: BrowserTab[]; shown?: string } & BrowserHistory)
	| { type: "handoff"; on: boolean; reason?: string }
	| ({ type: "avatar"; expiresAt: number | null } & AvatarViewerGrant)
	| { type: "avatar-voice"; on: boolean }
	| ({ type: "room"; expiresAt: number | null } & RoomGrant)
	| { type: "session-voice"; on: boolean }
	| { type: "ended"; reason: string }
	| CreateFrame;

export class BridgeAudio {
	#socket: WebSocket;
	#ended = false;
	#tagged = false;
	/** The host's binary frames carry a tag byte (from its `media-tags`). */
	#tagsIn = false;

	private constructor(socket: WebSocket) {
		this.#socket = socket;
	}

	/** Opens the bridge socket and resolves once it is open. */
	static async open(url: string, handlers: BridgeHandlers): Promise<BridgeAudio> {
		const socket = new WebSocket(url);
		socket.binaryType = "arraybuffer";
		const bridge = new BridgeAudio(socket);
		const opened = Promise.withResolvers<void>();
		let isOpen = false;
		const timer = setTimeout(() => {
			opened.reject(new Error(`voice bridge did not open within ${OPEN_TIMEOUT_MS / 1000}s`));
			socket.close();
		}, OPEN_TIMEOUT_MS);

		socket.addEventListener("open", () => {
			isOpen = true;
			clearTimeout(timer);
			opened.resolve();
		});
		socket.addEventListener("message", message => {
			const data: unknown = message.data;
			if (typeof data !== "string") {
				if (!(data instanceof ArrayBuffer)) return;
				const bytes = new Uint8Array(data);
				if (!bridge.#tagsIn) handlers.onAudio(bytes);
				else if (bytes[0] === TAG_IN_PCM) handlers.onAudio(bytes.subarray(1));
				else if (bytes[0] === TAG_IN_CAMERA) handlers.onCamera(bytes.subarray(1));
				return;
			}
			let frame: unknown;
			try {
				frame = JSON.parse(data);
			} catch {
				return;
			}
			if (typeof frame !== "object" || frame === null || !("type" in frame)) return;
			const record = frame as Record<string, unknown>;
			if (record.type === "mute" && typeof record.muted === "boolean") handlers.onMute(record.muted);
			else if (record.type === "camera" && record.mime === "image/jpeg" && typeof record.data === "string" && record.data) {
				handlers.onCameraStill(record.data);
			} else if (record.type === "video-enable" && (record.who === "you" || record.who === "bot") && typeof record.on === "boolean") {
				handlers.onVideoEnable(record.who, record.on);
			} else if (record.type === "voice" && typeof record.voice === "string") handlers.onVoice(record.voice);
			else if (record.type === "media" && record.video === "h264") {
				handlers.onMedia({ camera: record.camera === "h264" });
			} else if (record.type === "media-tags") {
				bridge.#tagsIn = true;
			} else if (record.type === "share" && (record.target === "browser" || record.target === "computer") && typeof record.on === "boolean") {
				handlers.onShare(record.target, record.on);
			} else if (record.type === "control" && typeof record.human === "boolean") handlers.onControl(record.human);
			else if (record.type === "input") {
				const input = parseHumanInput(record);
				if (input) handlers.onInput(input);
			} else if (record.type === "chat" && typeof record.text === "string") {
				handlers.onChat(record.text, typeof record.id === "string" ? record.id : undefined);
			} else if (record.type === "avatar-direct" && typeof record.room === "string" && typeof record.on === "boolean") {
				handlers.onAvatarDirect(record.room, record.on);
			} else if (record.type === "screen-direct" && typeof record.room === "string" && typeof record.on === "boolean") {
				handlers.onScreenDirect(record.room, record.on);
			} else if (record.type === "voice-direct" && typeof record.room === "string" && typeof record.on === "boolean") {
				handlers.onVoiceDirect(record.room, record.on);
			} else if (record.type === "stop") handlers.onStop();
			else if (record.type === "agent" && (record.action === "pause" || record.action === "resume" || record.action === "stop")) {
				handlers.onAgentControl(record.action);
			} else if (record.type === "tab" && typeof record.id === "string") handlers.onTab(record.id);
			else if (record.type === "handoff-done") handlers.onHandoffDone();
			else if (record.type === "create" && typeof record.on === "boolean") handlers.onCreate({ type: "create", on: record.on });
			else if (record.type === "create-play" && typeof record.id === "string") handlers.onCreate({ type: "create-play", id: record.id });
			else if (record.type === "create-edit" && Number.isInteger(record.version)) {
				const op = parseEditOp(record.op);
				if (op) handlers.onCreate({ type: "create-edit", version: record.version as number, op });
			} else if (record.type === "create-export" && isAspect(record.aspect)) handlers.onCreate({ type: "create-export", aspect: record.aspect });
		});
		socket.addEventListener("error", () => {
			// The close event that follows reports the failure.
		});
		socket.addEventListener("close", event => {
			clearTimeout(timer);
			if (!isOpen) {
				opened.reject(new Error(`voice bridge closed before opening (${event.code} ${event.reason})`));
				return;
			}
			if (!bridge.#ended) {
				bridge.#ended = true;
				handlers.onClose();
			}
		});
		await opened.promise;
		return bridge;
	}

	get open(): boolean {
		return !this.#ended && this.#socket.readyState === WebSocket.OPEN;
	}

	/** Acks the host's `media` ask with all of it this side takes; binary frames after the ack are tagged. */
	ackMedia(ask: MediaAsk): void {
		this.send({ type: "media", video: "h264", ...(ask.camera ? { camera: "h264" } : {}) });
		this.#tagged = true;
	}

	sendAudio(pcm: Uint8Array): void {
		if (!this.open) return;
		if (this.#tagged) this.#socket.send(Buffer.concat([TAG_PCM, pcm]));
		else this.#socket.send(pcm);
	}

	send(event: BridgeEvent): void {
		if (this.open) this.#socket.send(JSON.stringify(event));
	}

	/** Sends one H.264 access unit (`who` bot: the avatar, screen: the shared screen), or drops it
	 *  before the ack or while the socket is backed up, so audio is never late behind video. */
	sendH264(accessUnit: Uint8Array, who: "bot" | "screen" = "bot"): boolean {
		if (!this.open || !this.#tagged || this.#socket.bufferedAmount > MAX_VIDEO_BACKLOG) return false;
		this.#socket.send(Buffer.concat([who === "bot" ? TAG_H264 : TAG_SCREEN, accessUnit]));
		return true;
	}

	/** Tells the browser the call ended, then closes the socket. */
	end(reason: string): void {
		if (this.#ended) return;
		this.send({ type: "ended", reason });
		this.#ended = true;
		this.#socket.close(1000, "ended");
	}
}
