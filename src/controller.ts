/**
 * Live voice controller: owns the uRun realtime connection, the audio (microphone/speaker, or a
 * bridge socket for a call host's calls), the bot's avatar video, and the mapping between
 * voice delegations and omp/Pi agent turns.
 *
 *   user speech --> session.input_transcript.delta (accumulated)
 *   session.delegation.created --> pi.sendUserMessage(request)        (starts or steers a turn)
 *   agent_end final text       --> session.commentary.append (spoken) with the delegation id
 *   assistant progress text    --> session.thinking.append  (quiet context)
 *   bot speech (output transcript) --> LTX avatar prompts --> H.264 down the bridge
 *   bot audio --> the bridge; while the avatar speaks, its own voice goes instead (in step with its lips)
 *   ⚡ fast mode: one Sense session arms the call's modules (module.ts: a condition plus code) on the mic
 *     (front-door.ts); a module whose condition turns true runs its code on the shown screen (module-runner.ts:
 *     DOM and CDP first, Dexter for pixels). A request no module covers escalates to the voice agent: it hears
 *     the caller (voice in), the session's ⚡ prompt is appended to it (skills.ts), and its reply text is a new
 *     module that joins Sense's app. The call's one voice session is never replaced.
 *
 * Video rides beside the voice session and never restarts it: the GPT-Live session id is the same
 * before, during and after video on/off. A voice pick restarts it: the voice agent fixes a session's
 * voice and model at `session.start` (GPT-Live refuses them in `session.update`), so the call moves to
 * a new session, and the bridge stays up. The call starts on the voice agent (`voice-agent`) and stays
 * on it: ⚡ appends to that session and never moves it.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEvent } from "@urun-sh/sense";
import { type Act, framePath } from "./act";
import { audioSetupProblem, CHUNK_BYTES, decodeAudioFile, Microphone, Speaker } from "./audio";
import { REPLY_GAP_MS, voiced } from "./audio-sync";
import { AvatarDirector, type ClipFrames, type ControlsPatch, DEFAULT_AVATAR_LOOK, DEFAULT_CLIP_FRAMES, LIPS_AFTER_CLIP_OUT_MS } from "./avatar";
import { type AvatarEvent, AvatarVideo, type AvatarViewerGrant, avatarVideoProblem } from "./avatar-video";
import { BridgeAudio, type CallState, type CreateIn, type ShareState, type ShareTarget } from "./bridge-audio";
import { activityLine } from "./browser-activity";
import { type CameraStill, CameraStills } from "./camera-stills";
import { CreateSession } from "./create/session";
import { slugify } from "./create/workspace";
import type { HumanInput } from "./human-input";
import { liveWebSocketUrl, normalizeBaseUrl, type UrunCredentials } from "./config";
import { LiveConnection } from "./connection";
import { CallDesktop, desktopProblem, useDisplay } from "./desktop";
import { browserDexterScreen, desktopDexterScreen, dropOnPage, dropTarget, HeldDexter } from "./dexter-held";
import { type DomAction, runDomStep } from "./dom";
import { FrontDoor, openSense } from "./front-door";
import { firstJsonObject, type Module, ModuleLibrary, parseModule } from "./module";
import { type ModuleHost, runModule } from "./module-runner";
import { agentFinalMessage, claimedAnswerMessage, HUMAN_CONTROL_BLOCK, HUMAN_TOOK_CONTROL, humanGaveBackMessage, liveInstructions, voiceRequestPrompt } from "./prompts";
import { copyChromium, findChromium, localChromium, SCREEN_HEIGHT, SCREEN_WIDTH, ScreenShare, screenShareProblem } from "./screen";
import { ScreenRoom } from "./screen-room";
import { FAST_CONTRACT, FAST_OFF, loadSkills } from "./skills";
import {
	chunkText,
	contextAppend,
	DEFAULT_MODEL,
	inputAudioAppend,
	inputMute,
	type RoomGrant,
	type ServerEvent,
	type SessionConfig,
	TranscriptTracker,
	transcriptItem,
	userImageItem,
	userTextItem,
} from "./protocol";
import { offerVoiceRequest, type VoiceResponder } from "./router";
import { DEFAULT_VOICE, isVoice, VOICES } from "./voices";

/** Wait after a delegation event for trailing transcript deltas before reading the request. */
const SETTLE_MS = 700;
const STATUS_KEY = "urun-live";
/** One camera still goes to the voice session at most this often (GPT-Live has no video input). */
export const CAMERA_STILL_MS = 3_000;
/** User speech this long after the bot's last transcript is a barge-in: the avatar stops its reply. */
const BARGE_IN_MS = 1_000;
/** A share the coding agent has not used for this long, while it is idle, turns off. */
const SHARE_IDLE_MS = 60_000;
/** An escalation waits this long for the voice agent's module. */
const ASK_TIMEOUT_MS = 8_000;
/** An escalation is asked this many times (the same words replayed) before it fails. */
const ASK_ATTEMPTS = 2;
/** Sent before each escalation's audio: the contract in one line, nearest to the words. */
const ASK_REMINDER = "FAST MODE: the next thing the caller says is a request for a module. Reply with ONE JSON object only (name, when, code). Never delegate, never speak.";
/** ⚡ on waits this long for Sense's first wave (the hub may queue its dial); then ⚡ is on regardless and arms when Sense answers. */
const SENSE_LIVE_MS = 30_000;

/** An escalation in flight: the voice agent's reply so far. */
interface Asking {
	text: string;
	startedAt: number;
	audio: Uint8Array[];
	attempt: number;
	timer: ReturnType<typeof setTimeout>;
}

export interface Message {
	role?: string;
	content?: unknown;
}

/** Text of the last assistant message in `messages` (the coding agent's final answer). */
export function lastAssistantText(messages: readonly Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		const text = messageText(message.content);
		if (text) return text;
	}
	return "";
}

export function messageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const part of content) {
		if (typeof part !== "object" || part === null || !("type" in part) || part.type !== "text") continue;
		if ("text" in part && typeof part.text === "string") parts.push(part.text);
	}
	return parts.join("\n").trim();
}

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

/** Bridge socket that replaces the microphone and speaker; `by` is who is calling. */
export interface BridgeTarget {
	url: string;
	by?: string;
}

export class LiveController {
	#pi: ExtensionAPI;
	#ctx: ExtensionContext | undefined;
	#connection: LiveConnection | undefined;
	#starting = false;
	#mic = new Microphone();
	#speaker = new Speaker();
	#tracker = new TranscriptTracker();
	/** Delegation ids announced by the server that still wait for an answer, oldest first. */
	#open: string[] = [];
	#micMuted = false;
	#headphones = false;
	#transcript: string[] = [];
	#assistantLine = "";
	#audioBytes = 0;
	#micEnabled = true;
	#bridge: BridgeAudio | undefined;
	/** `ready` went down the bridge: video and state may follow. */
	#bridgeReady = false;
	#credentials: UrunCredentials | undefined;
	#callStartedAt = 0;
	#avatarLook = DEFAULT_AVATAR_LOOK;
	#director: AvatarDirector | undefined;
	#video: AvatarVideo | undefined;
	/** The caller asked for bot video before the call was ready. */
	#videoWanted = false;
	#videoFrames = 0;
	#videoFirstFrameAt = 0;
	#videoDropped = 0;
	#lastBotSpeechAt = 0;
	/** The reply whose lips are being timed: when its first word arrived, and the runtime chunk that began on its words. */
	#replyTiming: { at: number; chunk?: number } | undefined;
	/** First bot word to that reply's lips on the avatar, per reply, newest last. */
	#videoLatencies: number[] = [];
	/** When the current reply's first audio arrived from the voice session; 0 once its avatar speaks. */
	#replyAudioAt = 0;
	#lastVoicedAudioAt = 0;
	/** First bot audio to first speaking avatar frame, per reply, newest last. */
	#audioLatencies: number[] = [];
	#clipFrames: ClipFrames = DEFAULT_CLIP_FRAMES;
	/** The avatar's voice reached us this video stream: it is the call's output instead of the session's TTS. */
	#avatarVoice = false;
	/** The caller barged in: the rest of the avatar's current reply is dropped until its next reply. */
	#avatarVoiceCut = false;
	/** The avatar room's latest play-only token (participant tokens only); the page gets each one. */
	#avatarGrant: { grant: AvatarViewerGrant; expiresAt: number | null } | undefined;
	/** The page plays the avatar's room itself: the avatar's video and voice stay off the bridge. */
	#avatarDirect = false;
	/** Create mode: the video session renders the agent's shots into a workspace instead of the avatar. */
	#create: CreateSession | undefined;
	#cameraOn = false;
	#camera: CameraStill | undefined;
	#cameraFeed: CameraStills | undefined;
	#cameraSentTs = -1;
	#cameraStills = 0;
	#stillTimer: ReturnType<typeof setInterval> | undefined;
	/** The caller's voice pick; undefined = the voice agent's default voice. */
	#voice: string | undefined;
	/** A voice pick or the ⚡ toggle is moving the call to a new session. */
	#switching = false;
	/** Open delegation ids announced by a session a voice pick replaced: the new session never announced them. */
	#carried = new Set<string>();
	/** The call's shared screen and its stream to the page; bridge calls only, while a share is on. */
	#screen: ScreenShare | undefined;
	/** The call's Xvfb desktop, while computer use is on: the share, Chromium and omp's computer helpers use it. */
	#desktop: CallDesktop | undefined;
	/** What the call shares now (`share {browser, computer}` on the bridge); both off until asked for. */
	#share: ShareState = { browser: false, computer: false };
	/** Share changes run one at a time per target, in order. */
	#shareQueues: Record<ShareTarget, Promise<unknown>> = { browser: Promise.resolve(), computer: Promise.resolve() };
	/** A browser launch is under way (the share stays up for it with nothing on yet). */
	#browserStarting = false;
	/** How long the call's last browser launch took, toggle to attachable. */
	#browserLaunchMs: number | undefined;
	#shareIdleTimer: ReturnType<typeof setTimeout> | undefined;
	/** The caller drives the shared screen: their input lands on it, and the agent's browser and computer wait. */
	#human = false;
	/** The agent was mid-task when the caller took the screen, or tried to use it meanwhile: giving it back resumes it. */
	#agentPaused = false;
	/** Agent turns that giving the screen back started; their final answers are spoken session-wide (no delegation). */
	#resumedTurns = 0;
	/** ⚡ fast mode: Sense arms the call's modules and the extension runs the armed one's code on the shown screen. Off until the caller or `/urun-live fast` turns it on. */
	#fast = false;
	/** The voice session's SFU room, from its latest `session.media`: the screen publishes there while fast mode is on. */
	#room: RoomGrant | undefined;
	#screenRoom: ScreenRoom | undefined;
	/** Fired modules run one at a time, in the order fired. */
	#runQueue: Promise<void> = Promise.resolve();
	/** Modules waiting or running: a module is queued once at a time. */
	#queued = new Set<string>();
	/** Stops the running act: the caller took the screen, or fast mode or the call ended. */
	#acting: AbortController | undefined;
	/** Stops the running module's code. */
	#moduleRun: AbortController | undefined;
	/** ⚡ fast mode's front door: the call's one Sense session, held from ⚡ on to ⚡ off. */
	#frontDoor: FrontDoor | undefined;
	/** The modules Sense is asked about while fast mode is on. */
	#library: ModuleLibrary | undefined;
	/** ⚡ fast mode's Dexter session, held while fast mode is on: plays the modules' dexter() gestures. */
	#dexter: HeldDexter | undefined;
	/** The escalation waiting for the voice agent's module, if any. */
	#asking: Asking | undefined;

	constructor(pi: ExtensionAPI) {
		this.#pi = pi;
	}

	bind(ctx: ExtensionContext): void {
		this.#ctx = ctx;
	}

	get active(): boolean {
		return this.#connection?.open === true;
	}

	get sessionId(): string | undefined {
		return this.#connection?.sessionId || undefined;
	}

	get headphones(): boolean {
		return this.#headphones;
	}

	set headphones(value: boolean) {
		this.#headphones = value;
	}

	/** The look the avatar is prompted with (`/urun-live avatar <prompt>`). */
	get avatarLook(): string {
		return this.#avatarLook;
	}

	get videoOn(): boolean {
		return this.#video?.running === true;
	}

	/** Frames per avatar clip (`/urun-live video clip 65|121`): shorter clips render sooner. */
	get clipFrames(): ClipFrames {
		return this.#clipFrames;
	}

	setClipFrames(frames: ClipFrames): void {
		this.#clipFrames = frames;
		this.#setControls(this.#director?.setFrames(frames));
	}

	/** Avatar frames sent this video stream, the rate they went at, frames dropped on a backed-up socket,
	 *  first-bot-word and first-bot-audio to first speaking avatar frame per reply, and camera stills
	 *  sent to the voice session. */
	get videoStats(): {
		frames: number;
		fps: number;
		dropped: number;
		latenciesMs: readonly number[];
		audioLatenciesMs: readonly number[];
		cameraStills: number;
	} {
		const seconds = this.#videoFirstFrameAt ? (Date.now() - this.#videoFirstFrameAt) / 1000 : 0;
		return {
			frames: this.#videoFrames,
			fps: seconds > 1 ? (this.#videoFrames - 1) / seconds : 0,
			dropped: this.#videoDropped,
			latenciesMs: this.#videoLatencies,
			audioLatenciesMs: this.#audioLatencies,
			cameraStills: this.#cameraStills,
		};
	}

	/** Connects to uRun Live. `audio: false` runs without microphone or speaker; `bridge` carries audio over that socket instead. */
	async start(
		ctx: ExtensionContext,
		credentials: UrunCredentials,
		options: { audio: boolean; bridge?: BridgeTarget },
	): Promise<void> {
		if (this.#connection || this.#starting) throw new Error("A live session is already running; /urun-live stop first.");
		this.bind(ctx);
		if (options.audio) {
			const problem = audioSetupProblem();
			if (problem) throw new Error(problem);
		}
		this.#starting = true;
		this.#micEnabled = options.audio;
		this.#tracker = new TranscriptTracker();
		this.#open = [];
		this.#audioBytes = 0;
		this.#transcript = [];
		if (options.bridge) this.#micMuted = false;
		this.#credentials = credentials;
		this.#callStartedAt = Date.now();
		this.#cameraOn = false;
		this.#camera = undefined;
		this.#cameraSentTs = -1;
		this.#cameraStills = 0;
		this.#videoWanted = false;
		this.#voice = undefined;
		this.#carried.clear();
		this.#fast = false;
		this.#room = undefined;
		this.#status("connecting…");
		try {
			if (options.bridge) this.#bridge = await this.#openBridge(options.bridge.url);
			this.#connection = await this.#connect(credentials, { model: DEFAULT_MODEL, instructions: liveInstructions(Boolean(this.#bridge)) });
			if (options.bridge && !this.#bridge) throw new Error("voice bridge closed while connecting");
		} catch (error) {
			this.#status(undefined);
			this.#connection?.close();
			this.#connection = undefined;
			this.#endBridge(`uRun Live failed to start: ${error instanceof Error ? error.message : String(error)}`);
			throw error;
		} finally {
			this.#starting = false;
		}
		if (this.#bridge) {
			this.#bridge.send({ type: "ready", sessionId: this.sessionId ?? "" });
			this.#bridgeReady = true;
			this.#stillTimer = setInterval(() => this.#guard(() => this.#sendCameraStill()), CAMERA_STILL_MS);
			this.#bridge.send({ type: "share", ...this.#share });
			this.#bridge.send({ type: "control", human: false });
			this.#sendAvatarGrant();
			// The browser share launches Chromium only when turned on; its files are copied to local disk
			// now, so that launch does not page Chromium in from a network home.
			const chrome = findChromium();
			if (chrome) void copyChromium(chrome);
		}
		this.#status(this.#idleStatus());
		if (options.audio) this.#startMic();
		if (this.#videoWanted) this.#setVideoFromCaller(true);
		this.#sendState();
		this.#sendVoices();
		this.#sendFast();
	}

	/** The voice the bot speaks: an id from `VOICES`. */
	get voice(): string {
		return this.#voice ?? DEFAULT_VOICE;
	}

	/**
	 * The caller's voice pick. Mid-call it moves the call to a new GPT-Live session started with that
	 * voice and seeded with the transcript so far; the bridge, mute, video and the coding agent's open
	 * requests carry over. A voice outside `VOICES`, or a failed restart, keeps the current voice.
	 * Either way the page is told the voice now speaking.
	 */
	async setVoice(voice: string): Promise<void> {
		if (!isVoice(voice) || voice === this.voice || this.#switching) {
			this.#sendVoices();
			return;
		}
		if (!this.#connection?.open || !this.#credentials) {
			this.#voice = voice;
			return;
		}
		this.#switching = true;
		this.#status("changing voice…");
		try {
			if (await this.#switchSession(voice)) this.#voice = voice;
			this.#status(this.#idleStatus());
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#status(`voice unchanged: ${message}`);
			this.#notify(`uRun Live voice change failed: ${message}`, "warning");
		} finally {
			this.#switching = false;
			this.#sendVoices();
		}
	}

	/** The session config for a session that replaces the call's: on the voice agent, in `voice`, seeded with the transcript so far. */
	#sessionConfig(voice: string | undefined): SessionConfig {
		return {
			model: DEFAULT_MODEL,
			instructions: liveInstructions(Boolean(this.#bridge)),
			voice,
			input: this.#transcript.map(line => (line.startsWith("you: ") ? transcriptItem("user", line.slice(5)) : transcriptItem("assistant", line.slice(6)))),
		};
	}

	/**
	 * Moves the call to a new session (`#sessionConfig`); the bridge, mute, video and the coding
	 * agent's open requests carry over, and the screen publishes into the new session's room once it
	 * names one. False when the call ended or restarted meanwhile; throws when the session did not start.
	 */
	async #switchSession(voice: string | undefined): Promise<boolean> {
		const old = this.#connection;
		const credentials = this.#credentials;
		if (!old?.open || !credentials) return false;
		const next = await this.#connect(credentials, this.#sessionConfig(voice));
		if (this.#connection !== old) {
			next.close();
			return false;
		}
		for (const id of this.#open) this.#carried.add(id);
		this.#connection = next;
		this.#stopScreenRoom();
		this.#room = undefined;
		if (this.#micMuted) next.send(inputMute(true));
		// The new session knows nothing of the old one's ⚡ prompt.
		if (this.#fast) this.#appendFastPrompt();
		old.close();
		return true;
	}

	/** Opens one GPT-Live session; its events count only while it is the call's session. */
	async #connect(credentials: UrunCredentials, config: SessionConfig): Promise<LiveConnection> {
		let connection: LiveConnection | undefined;
		connection = await LiveConnection.connect(
			{
				url: liveWebSocketUrl(credentials.baseUrl),
				apiKey: credentials.apiKey,
				config,
				onQueued: (position, depth) => this.#status(`queued ${position ?? "?"}/${depth ?? "?"}…`),
			},
			{
				onEvent: event =>
					this.#guard(() => {
						if (connection === this.#connection) this.#onEvent(event);
					}),
				onClose: (code, reason) =>
					this.#guard(() => {
						if (connection === this.#connection) this.#onClosed(code, reason);
					}),
			},
		);
		return connection;
	}

	/**
	 * Turns the bot's avatar video on or off. The voice session is untouched: video is a second
	 * stream (an LTX realtime runtime) driven by the session's own speech.
	 */
	setVideo(on: boolean): void {
		if (!on) {
			this.#stopVideo();
			this.#sendState();
			return;
		}
		if (this.#video?.running) return;
		const credentials = this.#credentials;
		if (!this.active || !credentials) throw new Error("No live session; start a call first.");
		const problem = avatarVideoProblem();
		if (problem) throw new Error(problem);
		const director = new AvatarDirector(this.#avatarLook, this.#clipFrames);
		this.#director = director;
		this.#videoFrames = 0;
		this.#videoFirstFrameAt = 0;
		this.#videoDropped = 0;
		this.#videoLatencies = [];
		this.#audioLatencies = [];
		this.#replyTiming = undefined;
		this.#replyAudioAt = 0;
		this.#avatarVoice = false;
		this.#avatarVoiceCut = false;
		const video = AvatarVideo.start(credentials, {
			onH264: accessUnit => this.#guard(() => this.#onAvatarH264(video, accessUnit)),
			onAudio: pcm => this.#guard(() => this.#onAvatarAudio(video, pcm)),
			onEvent: event => this.#guard(() => this.#onAvatarEvent(video, event)),
		});
		this.#video = video;
		video.set(director.baseline());
		this.#status("avatar video starting…");
		this.#sendState();
	}

	/** Sets the avatar's look and scene; a running avatar cuts to it at its next clip. */
	setAvatarLook(look: string): void {
		this.#avatarLook = look;
		const patch = this.#director?.setLook(look);
		if (patch) this.#video?.set(patch);
	}

	/** Create mode's workspace while it is on. */
	get create(): CreateSession | undefined {
		return this.#create;
	}

	/**
	 * Turns Create mode on or off (the caller's Create toggle or the agent's create_mode). On: the call's
	 * video session (started if it is off) stops playing the avatar and renders the agent's shots, each
	 * recorded into the workspace `<cwd>/create/<slug of title>/` (reopened if it exists). Off: the
	 * avatar takes the video back, cutting to its look. The voice keeps speaking through it all.
	 */
	setCreate(on: boolean, title?: string): CreateSession | undefined {
		if (!on) {
			this.#endCreate(true);
			return undefined;
		}
		if (this.#create) {
			this.#create.sendTimeline();
			return this.#create;
		}
		if (!this.#video?.running) this.setVideo(true);
		const counters = this.#director?.counters ?? { cut: 0, turn: 0 };
		// The shots' own audio stays off the call: the voice session's TTS is the call's voice. A page
		// playing the avatar's room mutes its voice; the avatar's next reply unmutes it.
		this.#director = undefined;
		this.#replyTiming = undefined;
		this.#avatarVoice = false;
		this.#cutAvatarVoice(true);
		const name = title?.trim() || `Create ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
		const create = new CreateSession(path.join(process.cwd(), "create", slugify(name)), name, {
			writeControls: patch => this.#video?.set({ ...patch }),
			send: frame => {
				if (this.#bridgeReady) this.#bridge?.send(frame);
			},
			note: text => {
				if (this.active) this.#connection?.send(contextAppend("commentary", text, null));
				this.#pi.sendMessage({ customType: "urun-live-create", content: [{ type: "text", text }], display: true }, { deliverAs: "nextTurn" });
			},
		});
		create.generator.setControls(counters);
		this.#create = create;
		create.sendTimeline();
		this.#sendState();
		return create;
	}

	/** Create mode ends; with `restore` the avatar takes the running video back. */
	#endCreate(restore: boolean): void {
		const create = this.#create;
		if (!create) return;
		this.#create = undefined;
		create.stop();
		const video = this.#video;
		if (!restore || !video?.running) return;
		const director = new AvatarDirector(this.#avatarLook, this.#clipFrames);
		director.setControls(create.generator.counters);
		this.#director = director;
		video.set(director.baseline());
	}

	#onCreateFrame(frame: CreateIn): void {
		if (frame.type === "create") {
			try {
				this.setCreate(frame.on);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				this.#status(`create mode unavailable: ${message}`);
				this.#notify(`uRun Live create mode: ${message}`, "warning");
			}
			return;
		}
		const create = this.#create;
		if (!create) return;
		if (frame.type === "create-play") void create.play(frame.id);
		else if (frame.type === "create-edit") create.edit(frame.op, frame.version);
		else void create.export(frame.aspect);
	}

	stop(): void {
		const connection = this.#connection;
		this.#connection = undefined;
		this.#mic.stop();
		this.#speaker.stop();
		this.#stopVideo();
		this.#endBridge("stopped");
		connection?.close();
		this.#open = [];
		this.#status(undefined);
		this.#ctx?.ui.setWidget(STATUS_KEY, undefined);
	}

	/** Injects typed user speech (no microphone), e.g. `/urun-live say …`. */
	say(text: string): void {
		this.#requireConnection().send(userTextItem(text));
	}

	/** Sends one PCM16 mono 24 kHz chunk of user audio, as the mic does: to the session, or with fast mode's loop running, to Sense first. */
	sendAudio(pcm: Uint8Array): void {
		this.#requireConnection();
		this.#hear(pcm);
	}

	/** Streams an audio file to the session as if it were spoken, in real time, then trailing silence. */
	async playFile(file: string, signal?: AbortSignal): Promise<void> {
		const connection = this.#requireConnection();
		const pcm = await decodeAudioFile(file);
		const silence = Buffer.alloc(CHUNK_BYTES * 20);
		for (const audio of [pcm, silence]) {
			for (let offset = 0; offset < audio.length; offset += CHUNK_BYTES) {
				if (signal?.aborted || !connection.open) return;
				this.sendAudio(audio.subarray(offset, offset + CHUNK_BYTES));
				await sleep(100);
			}
		}
	}

	setMuted(muted: boolean): void {
		this.#micMuted = muted;
		this.#connection?.send(inputMute(muted));
		this.#status(muted ? "muted" : "listening");
		this.#sendState();
	}

	/** Transcript lines shown to the user, newest last. */
	get transcript(): readonly string[] {
		return this.#transcript;
	}

	/** Audio bytes of assistant speech received this call. */
	get audioBytesReceived(): number {
		return this.#audioBytes;
	}

	/** Open delegation ids that are still waiting for an answer. */
	get openDelegations(): readonly string[] {
		return this.#open;
	}

	/** Progress text of the coding agent (assistant text before tool calls): quiet context for the voice model. */
	onAssistantProgress(text: string): void {
		const id = this.#open[0];
		if (!id || !this.active || !text) return;
		this.#think(id, text);
	}

	/** The coding agent finished: speak its final message and close the oldest open delegation. */
	onAgentFinished(text: string): void {
		this.#armShareIdle();
		const id = this.#open.shift();
		const resumed = !id && this.#resumedTurns > 0;
		if (resumed) this.#resumedTurns -= 1;
		if (!this.active || (!id && !resumed)) return;
		const body = agentFinalMessage(text || "The coding agent finished without a written summary.");
		if (id) this.#speak(id, body);
		else for (const chunk of chunkText(body)) this.#connection?.send(contextAppend("commentary", chunk, null));
	}

	/** Spoken context for delegation `id`. One a replaced session announced goes session-wide. */
	#speak(id: string, text: string): void {
		const target = this.#carried.delete(id) ? null : id;
		for (const chunk of chunkText(text)) this.#connection?.send(contextAppend("commentary", chunk, target));
	}

	/** Quiet context for delegation `id`; dropped for one a replaced session announced, since a
	 *  session-wide thinking line reaches the model as something the caller typed. */
	#think(id: string, text: string): void {
		if (this.#carried.has(id)) return;
		for (const chunk of chunkText(text)) this.#connection?.send(contextAppend("thinking", chunk, id));
	}

	#requireConnection(): LiveConnection {
		if (!this.#connection?.open) throw new Error("No live session; run /urun-live start first.");
		return this.#connection;
	}

	#onEvent(event: ServerEvent): void {
		switch (event.type) {
			case "session.input_transcript.delta":
				this.#tracker.addInput(event.delta);
				this.#pushLine("you", event.delta);
				this.#bridge?.send({ type: "transcript", who: "you", text: event.delta });
				if (this.#director && Date.now() - this.#lastBotSpeechAt > BARGE_IN_MS) {
					this.#setControls(this.#director.userSpeech());
					this.#cutAvatarVoice(true);
					this.#replyAudioAt = 0;
				}
				break;
			case "session.output_transcript.delta":
				// With fast mode on the reply is the module the voice agent writes: never shown, never spoken.
				if (this.#fast) {
					this.#onAskText(event.delta);
					break;
				}
				this.#pushLine("urun", event.delta);
				this.#bridge?.send({ type: "transcript", who: "bot", text: event.delta });
				this.#lastBotSpeechAt = Date.now();
				if (this.#director && !this.#fast) this.#onBotSpeech(this.#director, event.delta);
				break;
			case "session.output_audio.delta": {
				// Fast mode's voice agent answers with a module, in text; the caller never hears it.
				if (this.#fast) break;
				const pcm = Buffer.from(event.audio, "base64");
				this.#audioBytes += pcm.length;
				const isVoiced = voiced(pcm);
				this.#onBotAudio(isVoiced);
				if (this.#bridge && this.#video?.running && this.#avatarVoice) break;
				if (this.#bridge) this.#bridge.sendAudio(pcm);
				else if (this.#micEnabled) this.#speaker.write(pcm, error => this.#fail(error));
				break;
			}
			case "session.media":
				this.#onRoom(event.grant);
				break;
			case "session.delegation.created":
				// Fast mode never hands a request to the coding agent: a delegation is the voice agent failing to write a module.
				if (this.#fast) {
					this.#onAskDelegation();
					break;
				}
				this.#open.push(event.id);
				setTimeout(() => this.#guard(() => this.#dispatch(event.id)), SETTLE_MS);
				break;
			case "error":
				this.#notify(`uRun Live error ${event.code}: ${event.message}`, "error");
				break;
			default:
				break;
		}
	}

	/** Turns the pending speech into an agent turn, unless another extension claims the request. */
	#dispatch(delegationId: string): void {
		const ctx = this.#ctx;
		if (!ctx || !this.active) return;
		const request = this.#tracker.take();
		if (!request) {
			this.#notify("Voice delegation arrived without a transcript; nothing to run.", "warning");
			const id = this.#open.shift();
			if (id) this.#speak(id, "I did not catch a request to run.");
			return;
		}
		const claimed = offerVoiceRequest(
			(channel, data) => this.#pi.events.emit(channel, data),
			request,
			() => this.#responder(delegationId),
		);
		if (claimed) {
			// The claimer answers this delegation itself; the coding agent's FIFO must not consume its id.
			this.#open = this.#open.filter(id => id !== delegationId);
			this.#status("waiting for an answer…");
			return;
		}
		this.#status("working…");
		this.#pi.sendUserMessage(voiceRequestPrompt(request, this.#bridge ? { browser: this.#screen?.cdpUrl, computer: this.#share.computer } : undefined), ctx.isIdle() ? undefined : { deliverAs: "steer" });
	}

	/** Speaks into delegation `id` on behalf of whoever claimed its request. */
	#responder(id: string): VoiceResponder {
		return {
			progress: text => {
				if (!this.active) return;
				this.#think(id, text);
			},
			answer: text => {
				if (!this.active) return;
				this.#speak(id, claimedAnswerMessage(text));
				this.#status(this.#idleStatus());
			},
		};
	}

	#startMic(): void {
		this.#mic.start(
			pcm => {
				const connection = this.#connection;
				if (!connection || this.#micMuted) return;
				// Without headphones, send silence while the assistant is audible so it does not hear itself.
				const gated = !this.#headphones && this.#speaker.active;
				this.#hear(gated ? new Uint8Array(pcm.length) : pcm);
			},
			error => this.#fail(error),
		);
	}

	/** The caller's audio: with fast mode on, to Sense's front door, and to the voice agent only while an escalation waits (its live mic); else to the session. */
	#hear(pcm: Uint8Array): void {
		if (!this.#frontDoor) {
			this.#connection?.send(inputAudioAppend(pcm));
			return;
		}
		this.#frontDoor.hear(pcm);
		if (this.#asking) this.#connection?.send(inputAudioAppend(pcm));
	}

	/** Opens the bridge socket: its audio feeds the session (no echo gate; the browser cancels echo). */
	#openBridge(url: string): Promise<BridgeAudio> {
		const hangUp = (): void => {
			this.#bridge = undefined;
			if (this.active) this.#notify("uRun Live voice call ended by the caller.", "info");
			this.stop();
		};
		return BridgeAudio.open(url, {
			onAudio: pcm => {
				if (!this.#micMuted) this.#hear(pcm);
			},
			onMute: muted => this.#guard(() => this.setMuted(muted)),
			// The camera is on from its video-enable; frames alone do not turn it on (the page renders from state).
			// The decoder runs through camera off and on: the camera's track resumes without a keyframe.
			onCamera: accessUnit =>
				this.#guard(() => {
					this.#cameraFeed ??= new CameraStills(still => {
						if (this.#cameraOn) this.#camera = still;
					});
					this.#cameraFeed.push(accessUnit);
				}),
			onVideoEnable: (who, on) =>
				this.#guard(() => {
					if (who === "you") {
						this.#cameraOn = on;
						if (!on) this.#camera = undefined;
						this.#sendState();
					} else if (!this.#bridgeReady) this.#videoWanted = on;
					else this.#setVideoFromCaller(on);
				}),
			// setVoice reports its own failures (status + the voices frame); it never rejects.
			onVoice: voice => void this.setVoice(voice),
			onMedia: ask => this.#guard(() => this.#bridge?.ackMedia(ask)),
			onShare: (target, on) => {
				this.setShare(target, on).catch((error: unknown) => {
					this.#notify(`uRun Live ${target} share: ${error instanceof Error ? error.message : String(error)}`, "warning");
				});
			},
			onStop: () => this.#guard(() => this.stop()),
			onControl: human => this.#guard(() => this.setHumanControl(human)),
			onInput: input => this.#guard(() => this.#humanInput(input)),
			onCreate: frame => this.#guard(() => this.#onCreateFrame(frame)),
			onFast: on => this.#guard(() => this.setFast(on)),
			onAvatarDirect: (room, on) =>
				this.#guard(() => {
					if (room !== this.#avatarGrant?.grant.room) return;
					this.#avatarDirect = on;
					// The page starts with the room's voice on: a reply cut before it took over stays cut.
					if (on && this.#avatarVoiceCut) this.#bridge?.send({ type: "avatar-voice", on: false });
				}),
			onClose: () => this.#guard(hangUp),
		});
	}

	/** Sends `ended` to the browser and closes the bridge, if there is one. */
	#endBridge(reason: string): void {
		const bridge = this.#bridge;
		this.#bridge = undefined;
		this.#bridgeReady = false;
		clearInterval(this.#stillTimer);
		this.#stillTimer = undefined;
		this.#stopCamera();
		clearTimeout(this.#shareIdleTimer);
		this.#shareIdleTimer = undefined;
		this.#human = false;
		this.#agentPaused = false;
		void this.#stopFast();
		this.#screen?.stop();
		this.#screen = undefined;
		this.#share = { browser: false, computer: false };
		this.#stopDesktop();
		bridge?.end(reason);
	}

	/** Shared-screen stats for `/urun-live status`, or undefined without a share this call. */
	get screenStats(): { on: boolean; captured: number; sent: number; fps: number; browserLaunchMs?: number } | undefined {
		return this.#screen ? { on: this.#screen.on, ...this.#screen.stats, browserLaunchMs: this.#browserLaunchMs } : undefined;
	}

	/**
	 * Turns the call's shared browser or desktop on or off: the caller's toggle or the coding agent's
	 * set_screen_share. Nothing runs until one is on. The two are independent: each target's changes
	 * run in order on their own queue (a browser launch never waits on the desktop), and turning one
	 * off leaves the other running; the stage shows the one turned on or used last. Then
	 * `share {browser, computer}` tells the page, and the call host turns omp's computer helpers on or off
	 * with it. Resolves with the state now; rejects when no call is live or the host cannot run it.
	 */
	setShare(target: ShareTarget, on: boolean): Promise<ShareState & { cdpUrl?: string }> {
		const run = this.#shareQueues[target].then(() => (target === "browser" ? this.#applyBrowser(on) : this.#applyComputer(on)));
		this.#shareQueues[target] = run.catch(() => {});
		return run;
	}

	/** The coding agent used the browser or the computer: the share is not idle, and that one is shown. */
	onShareUse(target: ShareTarget): void {
		clearTimeout(this.#shareIdleTimer);
		this.#shareIdleTimer = undefined;
		this.#screen?.show(target === "computer" ? "desktop" : "browser");
	}

	get humanControl(): boolean {
		return this.#human;
	}

	/**
	 * The caller takes the shared screen (`on`) or gives it back. While they hold it, their input
	 * lands on the shown source and the agent's browser and computer calls are refused
	 * (blockedByHuman); a busy agent is told at once. Giving it back sends the agent a screenshot of
	 * the screen: a turn when the agent was paused, else context for its next one. Every change, and
	 * a take with no share on (refused), answers the page with `control {human, source}`.
	 */
	setHumanControl(on: boolean): void {
		const bridge = this.#bridge;
		if (!bridge || !this.#bridgeReady) return;
		const screen = this.#screen?.on ? this.#screen : undefined;
		if (on && !screen) {
			bridge.send({ type: "control", human: false });
			return;
		}
		if (on === this.#human) {
			bridge.send({ type: "control", human: on, source: screen?.shown });
			return;
		}
		this.#human = on;
		bridge.send({ type: "control", human: on, source: screen?.shown });
		const ctx = this.#ctx;
		if (on) {
			if (this.#fast) this.#preempt();
			clearTimeout(this.#shareIdleTimer);
			this.#shareIdleTimer = undefined;
			this.#agentPaused = !!ctx && !ctx.isIdle();
			if (this.#agentPaused) void this.#pi.sendUserMessage(HUMAN_TOOK_CONTROL, { deliverAs: "aside" }).catch(() => {});
			return;
		}
		const paused = this.#agentPaused;
		this.#agentPaused = false;
		this.#armShareIdle();
		void this.#handBack(screen, paused).catch((error: unknown) => {
			this.#notify(`uRun Live: handing the screen back failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		});
	}

	/** Why the agent's tool call must wait (the caller drives the shared screen), or undefined to run it. */
	blockedByHuman(toolName: string, input: Record<string, unknown>): string | undefined {
		if (!this.#human) return undefined;
		const code = typeof input.code === "string" ? input.code : "";
		const usesScreen =
			toolName === "browser" || toolName === "computer" || toolName === "set_screen_share" || (toolName === "eval" && /\b(computer|browser)\s*\./.test(code));
		if (!usesScreen) return undefined;
		this.#agentPaused = true;
		return HUMAN_CONTROL_BLOCK;
	}

	#humanInput(input: HumanInput): void {
		if (this.#human) this.#screen?.input(input);
	}

	async #handBack(screen: ScreenShare | undefined, paused: boolean): Promise<void> {
		const shown = screen?.shown;
		const shot = await screen?.snapshot().catch(() => undefined);
		// The caller took the screen again while the still was taken: the agent stays paused.
		if (this.#human) {
			this.#agentPaused ||= paused;
			return;
		}
		const text = humanGaveBackMessage(shot ? shown : undefined, paused);
		const content = shot ? [{ type: "text" as const, text }, { type: "image" as const, data: shot, mimeType: "image/jpeg" }] : [{ type: "text" as const, text }];
		if (!paused) {
			this.#pi.sendMessage({ customType: "urun-live-control", content, display: true }, { deliverAs: "nextTurn" });
			return;
		}
		const ctx = this.#ctx;
		const idle = !ctx || ctx.isIdle();
		if (idle) this.#resumedTurns += 1;
		await this.#pi.sendUserMessage(content, idle ? undefined : { deliverAs: "aside" });
	}

	#liveBridge(): BridgeAudio {
		if (!this.#bridge || !this.#bridgeReady) throw new Error("no call is live");
		return this.#bridge;
	}

	#shareResult(): ShareState & { cdpUrl?: string } {
		return { ...this.#share, cdpUrl: this.#screen?.cdpUrl };
	}

	async #applyBrowser(on: boolean): Promise<ShareState & { cdpUrl?: string }> {
		const bridge = this.#liveBridge();
		if (on === this.#share.browser) return this.#shareResult();
		if (!on) {
			this.#screen?.stopBrowser();
			this.#setShared(bridge, { browser: false });
			return this.#shareResult();
		}
		const problem = screenShareProblem();
		if (problem) throw new Error(problem);
		const chrome = findChromium();
		if (!chrome) throw new Error("no Chromium for the shared screen");
		const screen = this.#ensureScreen(bridge);
		const started = Date.now();
		this.#browserStarting = true;
		try {
			// The local copy when it is ready (copyChromium, at call start); else the install itself.
			await screen.startBrowser(localChromium(chrome) ?? chrome);
		} catch (error) {
			this.#browserStarting = false;
			if (this.#screen === screen) {
				screen.stopBrowser();
				this.#dropIdleScreen();
			}
			throw error;
		}
		this.#browserStarting = false;
		if (this.#bridge !== bridge || this.#screen !== screen) throw new Error("the call ended");
		this.#browserLaunchMs = Date.now() - started;
		this.#setShared(bridge, { browser: true });
		return this.#shareResult();
	}

	async #applyComputer(on: boolean): Promise<ShareState & { cdpUrl?: string }> {
		const bridge = this.#liveBridge();
		if (on === this.#share.computer) return this.#shareResult();
		if (!on) {
			this.#screen?.setDisplay(undefined);
			this.#stopDesktop();
			this.#setShared(bridge, { computer: false });
			return this.#shareResult();
		}
		const problem = desktopProblem();
		if (problem) throw new Error(problem);
		const desktop = await CallDesktop.start();
		if (!desktop) throw new Error("no Xvfb for the call desktop");
		if (this.#bridge !== bridge) {
			desktop.stop();
			throw new Error("the call ended");
		}
		this.#desktop = desktop;
		// omp's computer helpers find the display through DISPLAY.
		await useDisplay(desktop.display);
		if (this.#bridge !== bridge || this.#desktop !== desktop) throw new Error("the call ended");
		this.#ensureScreen(bridge).setDisplay(desktop.display);
		this.#setShared(bridge, { computer: true });
		return this.#shareResult();
	}

	/** Records a change of what the call shares and tells the page (and through it the call host). */
	#setShared(bridge: BridgeAudio, change: Partial<ShareState>): void {
		this.#share = { ...this.#share, ...change };
		this.#dropIdleScreen();
		bridge.send({ type: "share", ...this.#share });
		// Control ends with the share: nothing is left to drive.
		if (this.#human && !this.#screen?.on) this.setHumanControl(false);
		this.#armShareIdle();
	}

	/** The share's encoder and sources go once nothing is on or starting. */
	#dropIdleScreen(): void {
		if (this.#share.browser || this.#share.computer || this.#browserStarting) return;
		this.#screen?.stop();
		this.#screen = undefined;
		this.#stopScreenRoom();
	}

	#ensureScreen(bridge: BridgeAudio): ScreenShare {
		if (this.#screen) return this.#screen;
		const share: ScreenShare = new ScreenShare(
			{
				state: state => {
					if (this.#screen === share) bridge.send({ type: "screen", ...state });
				},
				activity: activity => {
					if (this.#screen !== share) return;
					if (activity.kind === "move" || activity.kind === "press") {
						bridge.send({ type: "pointer", x: activity.x, y: activity.y, click: activity.kind === "press" });
					}
					const text = activityLine(activity);
					if (text) bridge.send({ type: "activity", kind: "action", text });
				},
				tabs: (tabs, shown) => {
					if (this.#screen === share) bridge.send({ type: "tabs", tabs, ...(shown ? { shown } : {}) });
				},
				h264: accessUnit => {
					if (this.#screen !== share) return;
					bridge.sendH264(accessUnit, "screen");
					this.#screenRoom?.push(accessUnit);
				},
				failed: (source, reason) =>
					this.#guard(() => {
						if (this.#screen !== share || this.#bridge !== bridge) return;
						// Only the failed source goes off; the other keeps running.
						if (source === "browser") {
							share.stopBrowser();
							this.#setShared(bridge, { browser: false });
						} else {
							share.setDisplay(undefined);
							this.#stopDesktop();
							this.#setShared(bridge, { computer: false });
						}
						this.#notify(`uRun Live ${source} share stopped: ${reason}`, "warning");
					}),
			},
		);
		this.#screen = share;
		this.#startScreenRoom();
		return share;
	}

	#stopDesktop(): void {
		if (!this.#desktop) return;
		this.#desktop.stop();
		this.#desktop = undefined;
		void useDisplay(undefined);
	}

	/** With a share on and the coding agent idle, everything turns off after SHARE_IDLE_MS unused (not while fast mode drives it). */
	#armShareIdle(): void {
		clearTimeout(this.#shareIdleTimer);
		this.#shareIdleTimer = undefined;
		if ((!this.#share.browser && !this.#share.computer) || this.#human || this.#fast) return;
		this.#shareIdleTimer = setTimeout(() => {
			this.#shareIdleTimer = undefined;
			if (this.#ctx && !this.#ctx.isIdle()) return;
			for (const target of ["browser", "computer"] as const) this.setShare(target, false).catch(() => {});
		}, SHARE_IDLE_MS);
	}

	/** The caller's video-enable for the bot: a failure is said on the call and the state stays off. */
	#setVideoFromCaller(on: boolean): void {
		try {
			this.setVideo(on);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#status(`avatar video unavailable: ${message}`);
			this.#notify(`uRun Live avatar video: ${message}`, "warning");
			this.#sendState();
		}
	}

	#stopCamera(): void {
		this.#cameraFeed?.stop();
		this.#cameraFeed = undefined;
		this.#camera = undefined;
	}

	/** The latest camera frame, if it is new, goes to the voice session as a still. */
	#sendCameraStill(): void {
		const frame = this.#camera;
		if (!this.#cameraOn || !frame || frame.ts === this.#cameraSentTs || !this.active) return;
		this.#cameraSentTs = frame.ts;
		this.#connection?.send(userImageItem(frame.mime, frame.data));
		this.#cameraStills += 1;
	}

	#sendState(): void {
		if (!this.#bridgeReady) return;
		const state: CallState = {
			mic: this.#micMuted ? "muted" : "on",
			camera: this.#cameraOn ? "on" : "off",
			botVideo: this.#video?.running ? "on" : "off",
		};
		this.#bridge?.send({ type: "state", ...state });
	}

	/** The voices the page can pick and the one speaking (after `ready`, and after every pick). */
	#sendVoices(): void {
		if (!this.#bridgeReady) return;
		this.#bridge?.send({ type: "voices", voices: VOICES, voice: this.voice });
	}

	/** ⚡ fast mode is on. */
	get fast(): boolean {
		return this.#fast;
	}

	/**
	 * ⚡ fast mode on or off (`/urun-live fast`, the page's ⚡ toggle). On: one Sense session opens and
	 * stays open, asking the call's modules' conditions of the mic (front-door.ts); one Dexter session opens
	 * beside it; the voice agent's one session is told the module-writing contract. A module whose condition
	 * turns true runs its code on the shown screen; a request no module covers escalates to the voice agent,
	 * which writes a new module that joins Sense's app. Off: the running module stops, the Sense and Dexter
	 * sessions close, and the voice agent is told fast mode is off. The call's voice session is never replaced.
	 * A failed ⚡ on (Sense did not open) shows the caller "⚡ unavailable". Either way the page hears the state now in force.
	 */
	setFast(on: boolean): void {
		this.#requireConnection();
		if (on === this.#fast || this.#switching) {
			this.#sendFast();
			return;
		}
		this.#switching = true;
		this.#status(on ? "starting fast mode…" : "ending fast mode…");
		let unavailable = false;
		void (on ? this.#startFast() : this.#stopFast())
			.catch((error: unknown) => {
				unavailable = on;
				this.#notify(`uRun Live fast mode stays ${this.#fast ? "on" : "off"}: ${error instanceof Error ? error.message : String(error)}`, "warning");
			})
			.finally(() =>
				this.#guard(() => {
					this.#switching = false;
					this.#armShareIdle();
					this.#status(unavailable ? "⚡ unavailable" : this.#idleStatus());
					this.#sendFast();
				}),
			);
	}

	/** ⚡ on: opens the one Sense session and the one Dexter session, then tells the voice agent the contract. Throws when Sense does not open. */
	async #startFast(): Promise<void> {
		const started = Date.now();
		const credentials = this.#credentials;
		if (!credentials) return;
		const { sense, sdk } = openSense(normalizeBaseUrl(credentials.baseUrl), credentials.apiKey);
		if (this.#credentials !== credentials || !this.#connection?.open) {
			await sense.close();
			return;
		}
		const library = new ModuleLibrary(() => this.#frontDoor?.refresh());
		const door = new FrontDoor({ sense, library, fire: module => this.#fire(module), ask: audio => this.#ask(audio), log: line => this.#notify(line, "info") }, sdk);
		this.#library = library;
		this.#frontDoor = door;
		this.#fast = true;
		this.#notify("[fast] Sense session opened", "info");
		// The SDK redials a lane that ends on its own; `redial_failed` is the end of Sense.
		sense.onEvent((event: SessionEvent) =>
			this.#guard(() => {
				if (this.#frontDoor !== door || event.type !== "redial_failed") return;
				this.#notify(`uRun Live fast mode ends: Sense is unavailable (${event.message ?? "no reason"}).`, "warning");
				this.setFast(false);
			}),
		);
		const problem = avatarVideoProblem();
		if (problem) this.#notify(`uRun Live fast mode: the session cannot see the screen: ${problem}`, "warning");
		this.#startScreenRoom();
		this.#holdDexter();
		this.#appendFastPrompt();
		const timeout = Promise.withResolvers<boolean>();
		const timer = setTimeout(() => timeout.resolve(false), SENSE_LIVE_MS);
		const live = await Promise.race([door.ready.then(() => true), timeout.promise]);
		clearTimeout(timer);
		if (live) this.#notify(`[fast] Sense answered ${Date.now() - started} ms after fast mode started`, "info");
		else this.#notify(`[fast] Sense has not answered within ${SENSE_LIVE_MS / 1000} s (its dial is queued); fast mode is on and arms when it does`, "warning");
	}

	/** ⚡ off: stops the running module and closes the Sense and Dexter sessions; the voice agent goes back to delegating. */
	async #stopFast(): Promise<void> {
		const door = this.#frontDoor;
		this.#fast = false;
		this.#frontDoor = undefined;
		this.#library = undefined;
		this.#endAsk();
		this.#moduleRun?.abort();
		this.#acting?.abort();
		this.#stopScreenRoom();
		if (this.#connection?.open) this.#connection.send(contextAppend("instructions", FAST_OFF, null));
		this.#releaseDexter();
		if (!door) return;
		await door.close().then(
			() => this.#notify("[fast] Sense session closed", "info"),
			(error: unknown) => this.#notify(`uRun Live: closing Sense failed: ${error instanceof Error ? error.message : String(error)}`, "warning"),
		);
	}

	/** The voice agent's ⚡ prompt on the call's one session: the contract, then each skill (one append each, 500 tokens at most). */
	#appendFastPrompt(): void {
		this.#connection?.send(contextAppend("instructions", FAST_CONTRACT, null));
		for (const skill of loadSkills()) this.#connection?.send(contextAppend("instructions", skill, null));
	}

	/** The caller's task no armed module covers: the voice agent hears it (voice in) and answers with a module (text out). */
	#ask(audio: Uint8Array[], attempt = 1): void {
		if (!this.#fast || this.#asking || !this.#connection?.open) return;
		const asking: Asking = {
			text: "",
			startedAt: Date.now(),
			audio,
			attempt,
			timer: setTimeout(() => this.#guard(() => this.#askFailed(asking, `the voice agent wrote no module within ${ASK_TIMEOUT_MS / 1000} s`)), ASK_TIMEOUT_MS),
		};
		this.#asking = asking;
		this.#notify(attempt === 1 ? "[fast] escalate: asking the voice agent for a module" : `[fast] escalate: asking the voice agent again (attempt ${attempt})`, "info");
		// The contract again, last before the words it applies to.
		this.#connection.send(contextAppend("instructions", ASK_REMINDER, null));
		for (const pcm of audio) this.#connection.send(inputAudioAppend(pcm));
	}

	/** The voice agent's reply text while an escalation waits: the module is the first complete JSON object in it. */
	#onAskText(delta: string): void {
		const asking = this.#asking;
		if (!asking) return;
		asking.text += delta;
		if (firstJsonObject(asking.text)) this.#finishAsk(asking);
	}

	/** The voice agent delegated instead of writing a module: this hearing failed at once (the delegation is never run) and the words are replayed. */
	#onAskDelegation(): void {
		const asking = this.#asking;
		if (asking) this.#askFailed(asking, "the voice agent delegated");
	}

	#finishAsk(asking: Asking): void {
		if (this.#asking !== asking) return;
		this.#endAsk();
		const module = parseModule(asking.text);
		if (typeof module === "string") {
			this.#notify(`[fast] the voice agent's module was refused: ${module}`, "warning");
			return;
		}
		try {
			this.#library?.add(module);
		} catch (error) {
			this.#notify(`[fast] the voice agent's module was refused: ${error instanceof Error ? error.message : String(error)}`, "warning");
			return;
		}
		this.#notify(`[fast] module ${module.name} written in ${Date.now() - asking.startedAt} ms; when: ${module.when}`, "info");
		this.#frontDoor?.suppress(module);
		this.#fire(module);
	}

	#askFailed(asking: Asking, reason: string): void {
		if (this.#asking !== asking) return;
		this.#endAsk();
		this.#notify(`[fast] escalation failed: ${reason}${asking.text.trim() ? `; the voice agent said: ${asking.text.trim().slice(0, 200)}` : ""}`, "warning");
		// The voice agent's first turn on a request often delegates anyway; a second hearing of the same words usually writes the module.
		if (asking.attempt < ASK_ATTEMPTS) this.#ask(asking.audio, asking.attempt + 1);
	}

	/** The escalation is over: the live mic stops going to the voice agent. */
	#endAsk(): void {
		if (this.#asking) clearTimeout(this.#asking.timer);
		this.#asking = undefined;
	}

	/** Runs a fired module's code on the shown screen, one module at a time. */
	#fire(module: Module): void {
		if (!this.#fast || module.origin === "escalation" || this.#queued.has(module.name)) return;
		this.#queued.add(module.name);
		this.#runQueue = this.#runQueue.then(async () => {
			if (!this.#fast) {
				this.#queued.delete(module.name);
				return;
			}
			const control = new AbortController();
			this.#moduleRun = control;
			const started = Date.now();
			this.#notify(`[fast] run ${module.name}`, "info");
			try {
				await runModule(module, this.#moduleHost(), control.signal);
				this.#notify(`[fast] ${module.name} done in ${Date.now() - started} ms`, "info");
			} catch (error) {
				this.#notify(`[fast] ${module.name} failed after ${Date.now() - started} ms: ${error instanceof Error ? error.message : String(error)}`, "warning");
			} finally {
				if (this.#moduleRun === control) this.#moduleRun = undefined;
				this.#queued.delete(module.name);
			}
		});
	}

	/** Opens the Dexter session fast mode holds, unless one is held; it gets ready in the background. */
	#holdDexter(): void {
		const credentials = this.#credentials;
		if (this.#dexter || !credentials) return;
		this.#dexter = new HeldDexter({ apiKey: credentials.apiKey, log: line => this.#notify(line, "info") });
	}

	/** Terminates the held Dexter session. */
	#releaseDexter(): void {
		const dexter = this.#dexter;
		this.#dexter = undefined;
		void dexter?.close();
	}

	#sendFast(): void {
		if (this.#bridgeReady) this.#bridge?.send({ type: "fast", on: this.#fast });
	}

	/** The session's room (or a fresh token for it): the screen publisher joins or keeps it. */
	#onRoom(grant: RoomGrant): void {
		this.#room = grant;
		if (this.#screenRoom) this.#screenRoom.grant(grant);
		else this.#startScreenRoom();
	}

	/** Publishes the shared screen into the session's room once fast mode, the room and a share all are. */
	#startScreenRoom(): void {
		const room = this.#room;
		if (!this.#fast || !room || !this.#screen || this.#screenRoom || avatarVideoProblem()) return;
		const publisher: ScreenRoom = ScreenRoom.start(room, (reason, failed) =>
			this.#guard(() => {
				if (publisher !== this.#screenRoom) return;
				// The session's next token (session.media) starts it again.
				this.#screenRoom = undefined;
				if (failed) this.#notify(`uRun Live screen publish ended: ${reason}`, "warning");
			}),
		);
		this.#screenRoom = publisher;
	}

	#stopScreenRoom(): void {
		this.#screenRoom?.stop();
		this.#screenRoom = undefined;
	}

	/** What a module's code does on the shown screen: DOM and CDP on the shared browser, keys on either source, Dexter for pixels. */
	#moduleHost(): ModuleHost {
		return {
			goto: url => this.#runAct({ kind: "navigate", url }),
			click: (role, name) => this.#runDom({ kind: "dom.click", role, name }),
			fill: (role, name, text) => this.#runDom({ kind: "dom.fill", role, name, text }),
			press: key => this.#runAct({ kind: "key", keys: [key] }),
			type: text => this.#runAct({ kind: "type", text }),
			evaluate: expression => this.#evaluate(expression),
			dexter: instruction => this.#runDexter(instruction),
		};
	}

	async #runDom(action: DomAction): Promise<void> {
		await this.#onScreen(async (screen, signal) => {
			const tab = await screen.browserTab();
			if (!tab) throw new Error(`${action.kind} needs the shared browser`);
			await runDomStep(tab, action, signal);
		});
	}

	/** Runs `expression` in the shared browser's page; its value, or the page's exception. */
	async #evaluate(expression: string): Promise<unknown> {
		let value: unknown;
		await this.#onScreen(async screen => {
			const tab = await screen.browserTab();
			if (!tab) throw new Error("evaluate needs the shared browser");
			const { result, exceptionDetails } = (await tab.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })) as {
				result: { value?: unknown };
				exceptionDetails?: { text?: string; exception?: { description?: string } };
			};
			if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text ?? "the page threw");
			value = result.value;
		});
		return value;
	}

	/**
	 * Plays one gesture through the held Dexter session on the shown screen. A drag on the browser
	 * whose drop target the page shows fails when it was released off it.
	 */
	async #runDexter(instruction: string): Promise<void> {
		await this.#onScreen(async (screen, signal) => {
			const dexter = this.#dexter;
			if (!dexter) throw new Error("fast mode holds no Dexter session");
			const tab = await screen.browserTab();
			const display = screen.shown === "desktop" ? this.#desktop?.display : undefined;
			if (!tab && !display) throw new Error("no screen is shared");
			const result = await dexter.play(instruction, tab ? await browserDexterScreen(tab) : await desktopDexterScreen(display as string), signal);
			this.#notify(`uRun Live dexter: ${result.how} in ${result.ms} ms (first move ${result.firstMoveMs ?? "-"} ms, ${result.moves} moves).`, "info");
			const target = dropTarget(instruction);
			const drop = tab && target && result.release ? await dropOnPage(tab, target, result.release) : undefined;
			if (drop && !drop.on) throw new Error(`the drag was released at (${drop.x}, ${drop.y}) on "${drop.under}", not on "${target}"`);
		});
	}

	async #runAct(act: Act): Promise<void> {
		await this.#onScreen((screen, signal) => {
			const at = framePath(act)?.[0];
			if (at && this.#bridgeReady) this.#bridge?.send({ type: "pointer", x: at.x / SCREEN_WIDTH, y: at.y / SCREEN_HEIGHT, click: act.kind.endsWith("click") });
			return screen.act(act, signal);
		});
	}

	/** Runs `run` on the shown screen: refused while the caller has control, stopped when they take it or fast mode ends. */
	async #onScreen(run: (screen: ScreenShare, signal: AbortSignal) => Promise<void>): Promise<void> {
		if (this.#human) throw new Error("the user has control of the screen");
		const screen = this.#screen?.on ? this.#screen : undefined;
		if (!this.#fast || !screen) throw new Error(this.#fast ? "no screen is shared" : "fast mode is off");
		const acting = new AbortController();
		this.#acting = acting;
		try {
			await run(screen, acting.signal);
		} finally {
			if (this.#acting === acting) this.#acting = undefined;
		}
	}

	/** The caller took the screen while fast mode is on: the running module and act stop. */
	#preempt(): void {
		this.#moduleRun?.abort();
		this.#acting?.abort();
	}

	#setControls(patch: ControlsPatch | undefined): void {
		if (patch) this.#video?.set(patch);
	}

	/** Bot speech drives the avatar; a reply's first word starts timing its first speaking frame. */
	#onBotSpeech(director: AvatarDirector, delta: string): void {
		const wasSpeaking = director.speaking;
		this.#setControls(director.botSpeech(delta));
		if (!wasSpeaking && director.speaking) {
			this.#replyTiming = { at: Date.now() };
			this.#cutAvatarVoice(false);
		}
	}

	/** The reply's first clip is denoised: its lips show `LIPS_AFTER_CLIP_OUT_MS` later. */
	#onReplyClipOut(wordAt: number): void {
		const lipsAt = Date.now() + LIPS_AFTER_CLIP_OUT_MS;
		this.#replyTiming = undefined;
		this.#videoLatencies.push(lipsAt - wordAt);
		if (this.#videoLatencies.length > 20) this.#videoLatencies.shift();
		if (this.#replyAudioAt) {
			this.#audioLatencies.push(lipsAt - this.#replyAudioAt);
			if (this.#audioLatencies.length > 20) this.#audioLatencies.shift();
			this.#replyAudioAt = 0;
		}
	}

	/** A reply's first voiced audio (after the session's silence) starts timing its lips on the avatar. */
	#onBotAudio(isVoiced: boolean): void {
		if (!isVoiced) return;
		const now = Date.now();
		if (this.#director && !this.#replyAudioAt && now - this.#lastVoicedAudioAt > REPLY_GAP_MS) this.#replyAudioAt = now;
		this.#lastVoicedAudioAt = now;
	}

	#onAvatarH264(video: AvatarVideo, accessUnit: Uint8Array): void {
		if (video !== this.#video) return;
		this.#create?.recorder.pushH264(accessUnit);
		const bridge = this.#bridge;
		if (!bridge || !this.#bridgeReady) return;
		// A page that plays the room itself has the frame already: count it without sending it.
		this.#countAvatarFrame(this.#avatarDirect || bridge.sendH264(accessUnit));
	}

	#countAvatarFrame(sent: boolean): void {
		if (!sent) {
			this.#videoDropped += 1;
			return;
		}
		if (!this.#videoFirstFrameAt) {
			this.#videoFirstFrameAt = Date.now();
			this.#status(this.#idleStatus());
		}
		this.#videoFrames += 1;
	}

	/** The avatar's own voice replaces the session's TTS on the bridge from its first chunk on (on the
	 *  page itself, when the page plays the room). */
	#onAvatarAudio(video: AvatarVideo, pcm: Uint8Array): void {
		if (video !== this.#video) return;
		if (this.#create) {
			this.#create.recorder.pushAudio(pcm);
			return;
		}
		this.#avatarVoice = true;
		if (this.#bridgeReady && !this.#avatarVoiceCut && !this.#avatarDirect) this.#bridge?.sendAudio(pcm);
	}

	/** Drops (barge-in) or restores (next reply) the avatar's voice, on the bridge or on the page. */
	#cutAvatarVoice(cut: boolean): void {
		if (cut === this.#avatarVoiceCut) return;
		this.#avatarVoiceCut = cut;
		if (this.#avatarDirect) this.#bridge?.send({ type: "avatar-voice", on: !cut });
	}

	#sendAvatarGrant(): void {
		const avatar = this.#avatarGrant;
		if (avatar && this.#bridgeReady) this.#bridge?.send({ type: "avatar", ...avatar.grant, expiresAt: avatar.expiresAt });
	}

	#onAvatarEvent(video: AvatarVideo, event: AvatarEvent): void {
		if (video !== this.#video) return;
		const director = this.#director;
		switch (event.type) {
			case "queued":
				this.#status(`avatar video queued ${event.position ?? "?"}/${event.depth ?? "?"}…`);
				return;
			case "live":
				return;
			case "controls":
				director?.setControls(event.controls);
				this.#create?.generator.setControls(event.controls);
				return;
			case "status": {
				const timing = this.#replyTiming;
				const { chunk, phase, prompt } = event.status;
				if (timing && director && typeof chunk === "number") {
					// The first chunk that began on this reply's words (a clip still playing the reply before it
					// is not one). The runtime counts a chunk once it is denoised, and the status doc is a
					// snapshot that can skip the brief "streaming" phase, so a higher count is the clip out.
					const ours = typeof prompt === "string" && director.speaksReply(prompt);
					if (timing.chunk === undefined && ours && phase === "denoising") timing.chunk = chunk;
					else if (timing.chunk === undefined ? ours && phase === "streaming" : chunk > timing.chunk) this.#onReplyClipOut(timing.at);
				}
				if (director) this.#setControls(director.status(event.status));
				this.#create?.generator.status(event.status);
				return;
			}
			case "viewer":
				if (event.grant.room !== this.#avatarGrant?.grant.room) this.#avatarDirect = false;
				this.#avatarGrant = { grant: event.grant, expiresAt: event.expiresAt };
				this.#sendAvatarGrant();
				return;
			case "ended":
				this.#endCreate(false);
				this.#video = undefined;
				this.#director = undefined;
				this.#avatarGrant = undefined;
				this.#avatarDirect = false;
				if (event.failed) this.#notify(`uRun Live avatar video ended: ${event.reason}`, "warning");
				this.#status(event.failed ? `avatar video ended: ${event.reason}` : this.#idleStatus());
				this.#sendState();
				return;
		}
	}

	#stopVideo(): void {
		this.#endCreate(false);
		const video = this.#video;
		this.#video = undefined;
		this.#director = undefined;
		this.#avatarGrant = undefined;
		this.#avatarDirect = false;
		this.#replyTiming = undefined;
		this.#replyAudioAt = 0;
		video?.stop();
	}

	#onClosed(code: number, reason: string): void {
		if (!this.#connection) return;
		this.#connection = undefined;
		this.#mic.stop();
		this.#speaker.stop();
		this.#stopVideo();
		this.#endBridge(`uRun Live ended (${code} ${reason || "closed"})`);
		this.#status(undefined);
		this.#notify(`uRun Live ended (${code} ${reason || "closed"}).`, code === 1000 ? "info" : "warning");
	}

	#fail(error: Error): void {
		this.#notify(`uRun Live audio error: ${error.message}`, "error");
		this.stop();
	}

	#pushLine(who: "you" | "urun", delta: string): void {
		const last = this.#transcript.at(-1);
		const prefix = `${who}: `;
		if (last?.startsWith(prefix) && !last.endsWith(".") && !last.endsWith("?") && !last.endsWith("!")) {
			this.#transcript[this.#transcript.length - 1] = last + delta;
		} else {
			this.#transcript.push(prefix + delta.trimStart());
		}
		if (this.#transcript.length > 40) this.#transcript.splice(0, this.#transcript.length - 40);
		this.#ctx?.ui.setWidget(STATUS_KEY, this.#transcript.slice(-3));
	}

	#status(text: string | undefined): void {
		this.#ctx?.ui.setStatus(STATUS_KEY, text ? `uRun Live: ${text}` : undefined);
		if (text) this.#bridge?.send({ type: "status", text });
	}

	#idleStatus(): string {
		if (this.#micMuted) return "muted";
		return this.#micEnabled || this.#bridge ? "listening" : "connected (text mode)";
	}

	#notify(message: string, type: "info" | "warning" | "error"): void {
		this.#ctx?.ui.notify(message, type);
	}

	/** Event callbacks run outside the host's error handling; an uncaught throw would kill the session. */
	#guard(fn: () => void): void {
		try {
			fn();
		} catch (error) {
			this.#notify(`uRun Live: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}
}
