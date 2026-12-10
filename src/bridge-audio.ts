/**
 * A call over a bridge WebSocket instead of a local microphone/speaker: a call host pipes a call
 * page's audio to this loopback socket. Bridge schema v2: every media stream rides the page's
 * WebRTC leg at the host, never JSON. The host asks
 * `media {video:"h264", camera?:"h264"}` when the call attaches, and the ack names what this side
 * takes. Until the ack, binary frames are untagged PCM16 mono 24 kHz both ways; after it binary
 * frames to the host carry a tag byte: 0 PCM, 1 one Annex-B H.264 access unit of the avatar, 2 one of the
 * bot's shared screen. With camera, the host sends `media-tags`, and its binary frames after it carry a
 * tag byte too: 0 the caller's mic PCM, 4 one access unit of the caller's camera (decoded here to
 * stills for the model). Every other frame is JSON text, and an unknown type is ignored.
 *   in:  mute {muted} | video-enable {who, on} | voice {voice} | media {video:"h264", camera?} |
 *        media-tags | share {target:"browser"|"computer", on} | control {human} |
 *        input {kind, ...} (human-input.ts) | avatar-direct {room, on} | stop
 *   out: status | ready {sessionId} | transcript {who, text} |
 *        state {mic, camera, botVideo} | voices {voices: [{id, label, hint?}], voice} |
 *        share {browser, computer} | screen {on, title, source} | control {human, source?} |
 *        media {video:"h264", camera?:"h264"} | avatar {url, token, gen, room, expiresAt} |
 *        avatar-voice {on} | ended {reason}
 * `voices` follows `ready` and answers every `voice` pick with the voice now speaking. `control`
 * {human:true} is the caller taking the shared screen (the agent's browser and computer pause), and
 * {human:false} giving it back; the bot answers each, and sends {human:false} after `ready`, so the
 * page shows who drives. Input counts only while the caller has control.
 * Avatar direct: with participant tokens, `avatar` hands the page a play-only token
 * for the avatar's SFU room (after `ready`, and again at each token refresh or new room). A page that
 * plays the room itself answers `avatar-direct {room, on:true}`; from then the avatar's video and
 * voice for that room stop riding the bridge, and `avatar-voice {on}` mutes and unmutes the room's
 * voice on the page (off at a barge-in, on at the next reply). `avatar-direct {on:false}` (the page's
 * join failed or ended) puts them back on the bridge. A page that ignores `avatar` changes nothing.
 */
import type { AvatarViewerGrant } from "./avatar-video";
import { type HumanInput, parseHumanInput } from "./human-input";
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
	/** The page plays the avatar's room `room` itself (true), or stopped or failed to (false). */
	onAvatarDirect(room: string, on: boolean): void;
	onStop(): void;
	/** The socket closed (either side); not called after a local `end()`. */
	onClose(): void;
}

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
	| ({ type: "avatar"; expiresAt: number | null } & AvatarViewerGrant)
	| { type: "avatar-voice"; on: boolean }
	| { type: "ended"; reason: string };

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
			else if (record.type === "video-enable" && (record.who === "you" || record.who === "bot") && typeof record.on === "boolean") {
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
			} else if (record.type === "avatar-direct" && typeof record.room === "string" && typeof record.on === "boolean") {
				handlers.onAvatarDirect(record.room, record.on);
			} else if (record.type === "stop") handlers.onStop();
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
