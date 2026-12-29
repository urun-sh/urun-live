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
 *        input {kind, ...} (human-input.ts) | avatar-direct {room, on} | stop |
 *        create {on} | create-play {id} | create-edit {version, op} | create-export {aspect} |
 *        fast {on} | join {url} | meeting {url} | meeting-chat {from, text, at} |
 *        meeting-chat-sent {id, ok, detail?}
 *   out: status | ready {sessionId} | transcript {who, text} |
 *        state {mic, camera, botVideo} | voices {voices: [{id, label, hint?}], voice} |
 *        share {browser, computer} | screen {on, title, source, own?} | control {human, source?} |
 *        media {video:"h264", camera?:"h264"} | avatar {url, token, gen, room, expiresAt} |
 *        avatar-voice {on} | ended {reason} |
 *        timeline {on, version, title, clips, program, overlays, exports, seconds} |
 *        clip-data {id, kind:"clip"|"export", seq, last, b64} | create-refused {version, reason, id?} |
 *        fast {on} | overlay {id, shape, x?, y?, w?, h?, text?, style?} | pointer {x, y, click} |
 *        activity {kind:"action", text} | tabs {tabs: [{id, title, url}], shown?} |
 *        meeting-chat-send {id, text}
 * `voices` follows `ready` and answers every `voice` pick with the voice now speaking. `control`
 * {human:true} is the caller taking the shared screen (the agent's browser and computer pause), and
 * {human:false} giving it back; the bot answers each, and sends {human:false} after `ready` and
 * whenever it takes the screen back itself, so the page shows who drives. A press in `input` (a
 * click, a key) takes control first; other input counts only while the caller has control.
 * Avatar direct: with participant tokens, `avatar` hands the page a play-only token
 * for the avatar's SFU room (after `ready`, and again at each token refresh or new room). A page that
 * plays the room itself answers `avatar-direct {room, on:true}`; from then the avatar's video and
 * voice for that room stop riding the bridge, and `avatar-voice {on}` mutes and unmutes the room's
 * voice on the page (off at a barge-in, on at the next reply). `avatar-direct {on:false}` (the page's
 * join failed or ended) puts them back on the bridge. A page that ignores `avatar` changes nothing.
 * Create mode (`create/session.ts`): `create {on}` is the caller's Create toggle; omp answers with
 * `timeline`, the whole workspace, sent again after every change (clips with state "recording",
 * "ready" or "failed", seconds, in, out and a thumb data URL; `program` the clip ids in order).
 * `create-play {id}` asks for a ready clip's or export's mp4, which comes as `clip-data` frames of at
 * most 160 KiB before base64 (the call host may close the bridge on a frame over 256 KiB), `last` on
 * the final one. `create-edit` carries the `version` the page saw and one op ({kind:"move", clip, to} |
 * {kind:"trim", clip, in, out} | {kind:"delete", clip}); a stale version or a bad op is answered
 * with `create-refused`, then a fresh `timeline`.
 * `create-export {aspect:"16:9"|"1:1"|"9:16"}` renders the program to an mp4.
 * ⚡ fast mode: `fast {on}` follows `ready` (off) and answers every `fast` toggle with the state now
 * in force; a page shows its ⚡ toggle only once it has one. While it is on, the programs of ⚡'s modules
 * act on the shared screen (act.ts): each act's point goes out as `pointer` (fractions of the frame,
 * `click` on a press) and each mark a program draws as `overlay` (overlay.ts; frame pixels). The page clears
 * its marks when fast mode or the screen goes off.
 * The shared browser (browser-activity.ts): input on its shown tab goes out as `pointer` (fractions of
 * the tab's viewport) and as `activity` lines for the action log (a click on something named, typing,
 * a key, a scroll, a tab opening a page); `tabs` lists its tabs other than the start page and names
 * the one on the stage, sent on every change (empty once the browser is off).
 * A meeting room host (join/room.ts) sends `meeting {url}` once the call is in the meeting and
 * `meeting-chat` for each message someone else posts in the meeting's own chat; `meeting-chat-send`
 * asks it to post in that chat, and it answers `meeting-chat-sent` with the same id.
 */
import type { AvatarViewerGrant } from "./avatar-video";
import type { CreateFrame } from "./create/session";
import { type Aspect, type EditOp, isAspect, parseEditOp } from "./create/workspace";
import { type HumanInput, parseHumanInput } from "./human-input";
import type { Overlay } from "./overlay";
import type { CallTab } from "./screen";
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
	/** A Create mode frame from the page. */
	onCreate(frame: CreateIn): void;
	/** The caller's ⚡ toggle: fast mode on or off. */
	onFast(on: boolean): void;
	/** The caller's "Join a call": move the call into the meeting at `url`. */
	onJoin(url: string): void;
	/** The socket closed (either side); not called after a local `end()`. */
	onClose(): void;
	/** Someone in the meeting the call joined posted in the meeting's chat. */
	onMeetingChat(message: MeetingChat): void;
	/** The call is in the meeting at `url` (a room host joined it). */
	onMeeting(url: string): void;
	/** The meeting room's answer to `meeting-chat-send` `id`. */
	onMeetingChatSent(id: string, ok: boolean, detail: string | undefined): void;
}

export interface MeetingChat {
	from: string;
	text: string;
	at: number;
}

export type CreateIn =
	| { type: "create"; on: boolean }
	| { type: "create-play"; id: string }
	| { type: "create-edit"; version: number; op: EditOp }
	| { type: "create-export"; aspect: Aspect };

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
	| { type: "screen"; on: boolean; title: string; source: "browser" | "desktop"; own?: { width: number; height: number; overlay: boolean } }
	| { type: "control"; human: boolean; source?: "browser" | "desktop" }
	| ({ type: "avatar"; expiresAt: number | null } & AvatarViewerGrant)
	| { type: "avatar-voice"; on: boolean }
	| { type: "ended"; reason: string }
	| { type: "fast"; on: boolean }
	| ({ type: "overlay" } & Overlay)
	| { type: "pointer"; x: number; y: number; click: boolean }
	| { type: "activity"; kind: "action"; text: string }
	| { type: "tabs"; tabs: CallTab[]; shown?: string }
	| { type: "meeting-chat-send"; id: string; text: string }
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
			else if (record.type === "create" && typeof record.on === "boolean") handlers.onCreate({ type: "create", on: record.on });
			else if (record.type === "create-play" && typeof record.id === "string") handlers.onCreate({ type: "create-play", id: record.id });
			else if (record.type === "create-edit" && Number.isInteger(record.version)) {
				const op = parseEditOp(record.op);
				if (op) handlers.onCreate({ type: "create-edit", version: record.version as number, op });
			} else if (record.type === "create-export" && isAspect(record.aspect)) handlers.onCreate({ type: "create-export", aspect: record.aspect });
			else if (record.type === "fast" && typeof record.on === "boolean") handlers.onFast(record.on);
			else if (record.type === "join" && typeof record.url === "string") handlers.onJoin(record.url);
			else if (record.type === "meeting-chat" && typeof record.text === "string" && record.text.trim()) {
				handlers.onMeetingChat({ from: typeof record.from === "string" && record.from ? record.from : "Someone", text: record.text, at: typeof record.at === "number" ? record.at : Date.now() });
			} else if (record.type === "meeting" && typeof record.url === "string") {
				handlers.onMeeting(record.url);
			} else if (record.type === "meeting-chat-sent" && typeof record.id === "string" && typeof record.ok === "boolean") {
				handlers.onMeetingChatSent(record.id, record.ok, typeof record.detail === "string" ? record.detail : undefined);
			}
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
