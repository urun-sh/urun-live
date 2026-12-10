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
 *
 * Video rides beside the voice session and never restarts it: the GPT-Live session id is the same
 * before, during and after video on/off. A voice pick does restart it: the voice agent fixes a session's
 * voice at `session.start` (GPT-Live refuses a voice in `session.update`), so the call moves to a
 * new session in that voice, seeded with the call's transcript, and the bridge stays up.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { audioSetupProblem, CHUNK_BYTES, decodeAudioFile, Microphone, Speaker } from "./audio";
import { REPLY_GAP_MS, voiced } from "./audio-sync";
import { AvatarDirector, type ClipFrames, type ControlsPatch, DEFAULT_AVATAR_LOOK, DEFAULT_CLIP_FRAMES, LIPS_AFTER_CLIP_OUT_MS } from "./avatar";
import { type AvatarEvent, AvatarVideo, type AvatarViewerGrant, avatarVideoProblem } from "./avatar-video";
import { type AgentControl, type AgentState, BridgeAudio, CHAT_MAX_CHARS, type CallState, type CreateIn, type ShareState, type ShareTarget } from "./bridge-audio";
import { activityLine } from "./browser-activity";
import { type CameraStill, CameraStills } from "./camera-stills";
import { CreateSession } from "./create/session";
import { slugify } from "./create/workspace";
import type { HumanInput } from "./human-input";
import { liveWebSocketUrl, type UrunCredentials } from "./config";
import { LiveConnection, type MediaEvent } from "./connection";
import { CallDesktop, desktopProblem, useDisplay } from "./desktop";
import { AGENT_RESUMED, agentFinalMessage, chatRequestPrompt, claimedAnswerMessage, HUMAN_CONTROL_BLOCK, HUMAN_TOOK_CONTROL, handoffMessage, holdMessage, humanGaveBackMessage, liveInstructions, voiceRequestPrompt } from "./prompts";
import { type BrowserRelaunch, copyChromium, findChromium, localChromium, ScreenShare, screenShareProblem } from "./screen";
import { ScreenRoom } from "./screen-room";
import {
	chunkText,
	contextAppend,
	DEFAULT_MODEL,
	inputAudioAppend,
	inputMute,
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
/** The caller has this long to finish a step the agent handed them. */
const HANDOFF_MS = 10 * 60_000;
/** An action log line is cut to this many characters. */
const STEP_MAX = 140;
/** The caller spoke while a request is with the agent and the voice said no words for this long: a hold line is spoken. */
const HOLD_AFTER_MS = 3_000;
/** At most one hold line this often. */
const HOLD_EVERY_MS = 8_000;
const WORDS = /[\p{L}\p{N}]/u;
const TOOL_STEPS: Record<string, string> = {
	browser: "it is working in the browser.",
	bash: "it is running a command.",
	edit: "it is editing files.",
	write: "it is editing files.",
	read: "it is reading files.",
	grep: "it is searching the code.",
	task: "it is running helper agents.",
	set_screen_share: "it is turning on the screen share.",
};
/** Times a call's shared browser is brought back after it dies before the share gives up and goes off. */
const BROWSER_RELAUNCHES = 3;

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

/** The page a call link names for the browser share (`?open=` on the bridge URL); http(s) only. */
function pageToOpen(bridgeUrl: string | undefined): string | undefined {
	if (!bridgeUrl) return undefined;
	try {
		const page = new URL(new URL(bridgeUrl).searchParams.get("open") ?? "");
		return page.protocol === "http:" || page.protocol === "https:" ? page.href : undefined;
	} catch {
		return undefined;
	}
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
	/** The avatar room's latest token for the page (play-only with participant tokens); the page gets each one. */
	#avatarGrant: { grant: AvatarViewerGrant; expiresAt: number | null } | undefined;
	/** The page plays the avatar's room itself: the avatar's video and voice stay off the bridge. */
	#avatarDirect = false;
	/** The voice session's SFU room, from its latest `session.media`; the page gets each viewer token as `room`. */
	#room: MediaEvent | undefined;
	/** Publishes the shared screen into `#room` while a share is on (bridge calls with the tap's SDK). */
	#screenRoom: ScreenRoom | undefined;
	/** The page plays the screen from the room itself: the screen stays off the bridge. */
	#screenDirect = false;
	/** The page sends the mic and plays the session's voice through `#room` itself: the bridge carries neither. */
	#voiceDirect = false;
	/** The last `session-voice` the page got while voice runs direct. */
	#sessionVoiceOn: boolean | undefined;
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
	#switchingVoice = false;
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
	/** Times this call's shared browser was brought back after dying. */
	#browserRelaunches = 0;
	#shareIdleTimer: ReturnType<typeof setTimeout> | undefined;
	/** The caller drives the shared screen: their input lands on it, and the agent's browser and computer wait. */
	#human = false;
	/** The agent was mid-task when the caller took the screen, or tried to use it meanwhile: giving it back resumes it. */
	#agentPaused = false;
	/** Agent turns no delegation started (giving the screen back, a chat message); their final answers are spoken session-wide. */
	#undelegatedTurns = 0;
	/** The coding agent, as the stage's Pause / Resume / Stop show it. */
	#agentState: AgentState = "idle";
	/** The caller paused or stopped the agent's run: its end is not its answer. */
	#halt: "pause" | "stop" | undefined;
	/** A step the agent handed the caller (ask_caller_to_take_over), until they press Done. */
	#handoff: PromiseWithResolvers<string> | undefined;
	/** The caller's last turn while a request is open: whether the voice answered it in words. */
	#holdTimer: ReturnType<typeof setTimeout> | undefined;
	#heard = false;
	#lastHoldAt = 0;
	/** The coding agent's latest step this run, for hold lines. */
	#step = "";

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
			this.#bridge.send({ type: "agent", state: this.#agentState });
			this.#sendAvatarGrant();
			this.#onRoom(this.#connection?.media);
			// The browser share launches Chromium only when turned on; its files are copied to local disk
			// now, so that launch does not page Chromium in from a network home.
			const chrome = findChromium();
			if (chrome) void copyChromium(chrome);
			// A call link with a page (`?open=`): the share is on and showing it before the caller joins.
			const page = pageToOpen(options.bridge?.url);
			if (page) {
				this.setShare("browser", true, "the call link", page).catch((error: unknown) => {
					this.#notify(`uRun Live could not open ${page}: ${error instanceof Error ? error.message : String(error)}`, "warning");
				});
			}
		}
		this.#status(this.#idleStatus());
		if (options.audio) this.#startMic();
		if (this.#videoWanted) this.#setVideoFromCaller(true);
		this.#sendState();
		this.#sendVoices();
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
		const old = this.#connection;
		const credentials = this.#credentials;
		if (!isVoice(voice) || voice === this.voice || this.#switchingVoice) {
			this.#sendVoices();
			return;
		}
		if (!old?.open || !credentials) {
			this.#voice = voice;
			return;
		}
		this.#switchingVoice = true;
		this.#status("changing voice…");
		try {
			const next = await this.#connect(credentials, {
				model: DEFAULT_MODEL,
				instructions: liveInstructions(Boolean(this.#bridge)),
				voice,
				input: this.#transcript.map(line =>
					line.startsWith("you: ") ? transcriptItem("user", line.slice(5)) : transcriptItem("assistant", line.slice(6)),
				),
			});
			if (this.#connection !== old) {
				// The call ended (or restarted) while the new session was starting.
				next.close();
				return;
			}
			this.#voice = voice;
			for (const id of this.#open) this.#carried.add(id);
			this.#connection = next;
			// The new session is a new room: the screen moves there, the page joins it.
			this.#onRoom(next.media);
			if (this.#micMuted) next.send(inputMute(true));
			old.close();
			this.#status(this.#idleStatus());
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.#status(`voice unchanged: ${message}`);
			this.#notify(`uRun Live voice change failed: ${message}`, "warning");
		} finally {
			this.#switchingVoice = false;
			this.#sendVoices();
		}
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
		this.#syncSessionVoice();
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
		clearTimeout(this.#holdTimer);
		this.#holdTimer = undefined;
		this.#status(undefined);
		this.#ctx?.ui.setWidget(STATUS_KEY, undefined);
	}

	/** Injects typed user speech (no microphone), e.g. `/urun-live say …`. */
	say(text: string): void {
		this.#requireConnection().send(userTextItem(text));
	}

	/** Sends one PCM16 mono 24 kHz chunk of user audio to the session. */
	sendAudio(pcm: Uint8Array): void {
		this.#requireConnection().send(inputAudioAppend(pcm));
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

	/** Progress text of the coding agent (assistant text before tool calls): quiet context for the voice
	 *  model, and its first sentence a step in the call's action log. */
	onAssistantProgress(text: string): void {
		const step = /^\s*(.+?[.!?:](?=\s|$)|.+)/.exec(text.replace(/\s+/g, " "))?.[1]?.trim();
		if (step) this.#step = step.length > STEP_MAX ? `${step.slice(0, STEP_MAX - 1)}…` : step;
		if (step && this.#bridgeReady) this.#bridge?.send({ type: "activity", kind: "step", text: this.#step });
		const id = this.#open[0];
		if (!id || !this.active || !text) return;
		this.#think(id, text);
	}

	/** A tool the coding agent started: what a hold line says it is doing when it wrote no progress text. */
	onAgentTool(toolName: string, code: string): void {
		const step = TOOL_STEPS[toolName === "eval" && /\bbrowser\s*\./.test(code) ? "browser" : toolName];
		if (step) this.#step = step;
	}

	/** The coding agent started a run: the stage shows Pause and Stop. */
	onAgentStart(): void {
		this.#halt = undefined;
		this.#step = "";
		this.#setAgentState("working");
	}

	/** The coding agent finished: speak its final message and close the oldest open delegation. A run
	 *  the caller paused keeps its delegation open for Resume; one they stopped says so. */
	onAgentFinished(text: string): void {
		const halt = this.#halt;
		this.#halt = undefined;
		if (halt === "pause") {
			const id = this.#open[0];
			if (id && this.active) this.#think(id, "The caller paused the coding agent from the call. It waits until they press Resume.");
			return;
		}
		this.#setAgentState("idle");
		this.#armShareIdle();
		const id = this.#open.shift();
		const undelegated = !id && this.#undelegatedTurns > 0;
		if (undelegated) this.#undelegatedTurns -= 1;
		if (!this.active || (!id && !undelegated)) return;
		const body = agentFinalMessage(halt === "stop" ? "The caller stopped the task from the call before it finished." : text || "The coding agent finished without a written summary.");
		if (id) this.#speak(id, body);
		else for (const chunk of chunkText(body)) this.#connection?.send(contextAppend("commentary", chunk, null));
	}

	/** The caller's Pause, Resume or Stop on the stage. Pause and Stop abort the run at once; Resume
	 *  asks the agent to carry on where it was. */
	controlAgent(action: AgentControl): void {
		const ctx = this.#ctx;
		if (!ctx) return;
		if (action === "resume") {
			if (this.#agentState !== "paused") return;
			this.#setAgentState("working");
			this.#pi.sendUserMessage(AGENT_RESUMED, ctx.isIdle() ? undefined : { deliverAs: "steer" });
			return;
		}
		if (this.#agentState === "working") {
			this.#halt = action;
			if (action === "pause") this.#setAgentState("paused");
			ctx.abort();
			return;
		}
		if (action === "stop" && this.#agentState === "paused") {
			this.#halt = "stop";
			this.onAgentFinished("");
		}
	}

	/**
	 * The agent hands the caller a step it must not or cannot do itself (a CAPTCHA, a sign-in, a
	 * payment): the stage shows `reason` with Take control and Done, and the voice asks for it.
	 * Resolves with what happened once they press Done, the call ends, the wait runs out, or `signal` aborts.
	 */
	async askCaller(reason: string, signal?: AbortSignal): Promise<string> {
		const bridge = this.#liveBridge();
		if (!this.#share.browser && !this.#share.computer) throw new Error("nothing is shared: turn on the browser or computer share first");
		this.#handoff?.resolve("Another take-over request replaced this one.");
		const handoff = Promise.withResolvers<string>();
		this.#handoff = handoff;
		bridge.send({ type: "handoff", on: true, reason });
		const id = this.#open[0];
		if (id && this.active) this.#speak(id, handoffMessage(reason));
		const timer = setTimeout(() => handoff.resolve(`The caller did not press Done within ${HANDOFF_MS / 60_000} minutes.`), HANDOFF_MS);
		const onAbort = () => handoff.resolve("The request was cancelled.");
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return await handoff.promise;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			if (this.#handoff === handoff) {
				this.#handoff = undefined;
				if (this.#bridge === bridge) bridge.send({ type: "handoff", on: false });
			}
		}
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

	/** Arms the check that the caller's last turn, while a request is with the agent, got a reply in words. */
	#armHold(): void {
		clearTimeout(this.#holdTimer);
		this.#holdTimer = this.#open.length > 0 && !this.#heard ? setTimeout(() => this.#guard(() => this.#hold()), HOLD_AFTER_MS) : undefined;
	}

	/** The voice gave the caller no words and no new request while the agent works: say it is still on it. */
	#hold(): void {
		this.#holdTimer = undefined;
		const id = this.#open[0];
		if (this.#heard || !id || !this.active || this.#agentState !== "working" || this.#handoff) return;
		if (Date.now() - this.#lastHoldAt < HOLD_EVERY_MS) return;
		this.#lastHoldAt = Date.now();
		const target = this.#carried.has(id) ? null : id;
		this.#connection?.send(contextAppend("commentary", holdMessage(this.#step), target));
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
				this.#heard = false;
				this.#armHold();
				break;
			case "session.output_transcript.delta":
				// A reply with no words yet ("." while a request is open) is neither shown nor posted.
				if (!this.#heard && !WORDS.test(event.delta)) break;
				this.#pushLine("urun", event.delta);
				this.#bridge?.send({ type: "transcript", who: "bot", text: event.delta });
				this.#lastBotSpeechAt = Date.now();
				if (this.#director) this.#onBotSpeech(this.#director, event.delta);
				if (WORDS.test(event.delta)) this.#heard = true;
				break;
			case "session.output_audio.delta": {
				const pcm = Buffer.from(event.audio, "base64");
				this.#audioBytes += pcm.length;
				const isVoiced = voiced(pcm);
				this.#onBotAudio(isVoiced);
				this.#syncSessionVoice();
				if (this.#bridge) {
					// The avatar's own voice is the call's output while it speaks; a page on voice direct has the TTS already.
					if (!this.#voiceDirect && !(this.#video?.running && this.#avatarVoice)) this.#bridge.sendAudio(pcm);
				} else if (this.#micEnabled) this.#speaker.write(pcm, error => this.#fail(error));
				break;
			}
			case "session.delegation.created":
				this.#open.push(event.id);
				this.#armHold();
				setTimeout(() => this.#guard(() => this.#dispatch(event.id)), SETTLE_MS);
				break;
			case "session.media":
				this.#onRoom(event);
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

	/** The caller's chat message: echoed to the page as delivered, then the coding agent's input as speech is (a turn, or steering one). */
	#callerChat(text: string, id: string | undefined): void {
		const message = text.trim().slice(0, CHAT_MAX_CHARS);
		const bridge = this.#bridge;
		const ctx = this.#ctx;
		if (!message || !bridge || !ctx || !this.active) return;
		bridge.send({ type: "chat", who: "you", ...(id ? { id } : {}), text: message });
		const idle = ctx.isIdle();
		if (idle) this.#undelegatedTurns += 1;
		this.#status("working…");
		this.#pi.sendUserMessage(chatRequestPrompt(message, { browser: this.#screen?.cdpUrl, computer: this.#share.computer }), idle ? undefined : { deliverAs: "steer" });
	}

	/** Posts the coding agent's message in the call's chat: links, code and exact strings that read badly aloud. */
	postChat(text: string): void {
		const message = text.trim();
		if (!message) throw new Error("the message is empty");
		this.#liveBridge().send({ type: "chat", who: "bot", text: message.slice(0, CHAT_MAX_CHARS) });
	}

	#startMic(): void {
		this.#mic.start(
			pcm => {
				const connection = this.#connection;
				if (!connection || this.#micMuted) return;
				// Without headphones, send silence while the assistant is audible so it does not hear itself.
				const gated = !this.#headphones && this.#speaker.active;
				connection.send(inputAudioAppend(gated ? new Uint8Array(pcm.length) : pcm));
			},
			error => this.#fail(error),
		);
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
				// On voice direct the session hears the room's mic; the page sends none here.
				if (!this.#micMuted && !this.#voiceDirect) this.#connection?.send(inputAudioAppend(pcm));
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
			// A page with no WebRTC leg sends stills itself.
			onCameraStill: data => {
				if (this.#cameraOn) this.#camera = { mime: "image/jpeg", ts: Date.now(), data };
			},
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
				this.setShare(target, on, "the caller").catch((error: unknown) => {
					this.#notify(`uRun Live ${target} share: ${error instanceof Error ? error.message : String(error)}`, "warning");
				});
			},
			onStop: () => this.#guard(() => this.stop()),
			onControl: human => this.#guard(() => this.setHumanControl(human)),
			onInput: input => this.#guard(() => this.#humanInput(input)),
			onChat: (text, id) => this.#guard(() => this.#callerChat(text, id)),
			onAgentControl: action => this.#guard(() => this.controlAgent(action)),
			onTab: id => this.#screen?.showTab(id),
			onCreate: frame => this.#guard(() => this.#onCreateFrame(frame)),
			onHandoffDone: () => this.#handoff?.resolve("The caller pressed Done: they finished the step. Check the screen before going on."),
			onAvatarDirect: (room, on) =>
				this.#guard(() => {
					if (room !== this.#avatarGrant?.grant.room) return;
					this.#avatarDirect = on;
					// The page starts with the room's voice on: a reply cut before it took over stays cut.
					if (on && this.#avatarVoiceCut) this.#bridge?.send({ type: "avatar-voice", on: false });
				}),
			onScreenDirect: (room, on) =>
				this.#guard(() => {
					if (room === this.#room?.grant.room) this.#screenDirect = on && this.#screenRoom !== undefined;
				}),
			onVoiceDirect: (room, on) =>
				this.#guard(() => {
					if (room !== this.#room?.grant.room) return;
					this.#voiceDirect = on;
					this.#sessionVoiceOn = undefined;
					this.#syncSessionVoice();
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
		this.#browserRelaunches = 0;
		this.#human = false;
		this.#agentPaused = false;
		this.#stopScreenRoom();
		this.#screen?.stop();
		this.#screen = undefined;
		this.#room = undefined;
		this.#voiceDirect = false;
		this.#share = { browser: false, computer: false };
		this.#stopDesktop();
		this.#handoff?.resolve("The call ended.");
		bridge?.end(reason);
	}

	/** Shared-screen stats for `/urun-live status`, or undefined without a share this call. */
	get screenStats(): { on: boolean; captured: number; sent: number; fps: number; browserLaunchMs?: number } | undefined {
		return this.#screen ? { on: this.#screen.on, ...this.#screen.stats, browserLaunchMs: this.#browserLaunchMs } : undefined;
	}

	/**
	 * Turns the call's shared browser or desktop on or off: the caller's toggle or the coding agent's
	 * set_screen_share (`by` names which, for the log). Nothing runs until one is on. The two are
	 * independent: each target's changes run in order on their own queue (a browser launch never
	 * waits on the desktop), and turning one off leaves the other running; the stage shows the one
	 * turned on or used last. Then `share {browser, computer}` tells the page, and the call host turns
	 * omp's computer helpers on or off with it. Resolves with the state now; rejects when no call is
	 * live or the host cannot run it.
	 */
	setShare(target: ShareTarget, on: boolean, by: string, page?: string): Promise<ShareState & { cdpUrl?: string }> {
		const run = this.#shareQueues[target].then(() => (target === "browser" ? this.#applyBrowser(on, by, page) : this.#applyComputer(on, by)));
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
			clearTimeout(this.#shareIdleTimer);
			this.#shareIdleTimer = undefined;
			this.#agentPaused = !!ctx && !ctx.isIdle();
			if (this.#agentPaused) void this.#pi.sendUserMessage(HUMAN_TOOK_CONTROL, { deliverAs: "aside" }).catch(() => {});
			return;
		}
		const paused = this.#agentPaused;
		this.#agentPaused = false;
		this.#handoff?.resolve("The caller took the screen and gave it back: they finished the step. Check the screen before going on.");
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
		if (idle) this.#undelegatedTurns += 1;
		await this.#pi.sendUserMessage(content, idle ? undefined : { deliverAs: "aside" });
	}

	#liveBridge(): BridgeAudio {
		if (!this.#bridge || !this.#bridgeReady) throw new Error("no call is live");
		return this.#bridge;
	}

	#shareResult(): ShareState & { cdpUrl?: string } {
		return { ...this.#share, cdpUrl: this.#screen?.cdpUrl };
	}

	async #applyBrowser(on: boolean, by: string, page?: string): Promise<ShareState & { cdpUrl?: string }> {
		const bridge = this.#liveBridge();
		if (on === this.#share.browser) return this.#shareResult();
		if (!on) {
			this.#screen?.stopBrowser();
			this.#setShared(bridge, { browser: false }, by);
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
			const launch = () => screen.startBrowser(localChromium(chrome) ?? chrome, page);
			// A Chromium that dies as it starts (its CDP socket refused) gets one more launch.
			await launch().catch((error: unknown) => (this.#screen === screen && this.#bridge === bridge ? launch() : Promise.reject(error)));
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
		this.#setShared(bridge, { browser: true }, by);
		return this.#shareResult();
	}

	async #applyComputer(on: boolean, by: string): Promise<ShareState & { cdpUrl?: string }> {
		const bridge = this.#liveBridge();
		if (on === this.#share.computer) return this.#shareResult();
		if (!on) {
			this.#screen?.setDisplay(undefined);
			this.#stopDesktop();
			this.#setShared(bridge, { computer: false }, by);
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
		this.#setShared(bridge, { computer: true }, by);
		return this.#shareResult();
	}

	/** Records a change of what the call shares, logs who or what made it (`why`), and tells the page (and through it the call host). */
	#setShared(bridge: BridgeAudio, change: Partial<ShareState>, why: string, level: "info" | "warning" = "info"): void {
		this.#share = { ...this.#share, ...change };
		this.#dropIdleScreen();
		bridge.send({ type: "share", ...this.#share });
		const what = Object.entries(change).map(([target, on]) => `${target} share ${on ? "on" : "off"}`).join(", ");
		const cdpUrl = change.browser ? ` at ${this.#screen?.cdpUrl}` : "";
		this.#notify(`uRun Live ${what}${cdpUrl} (${why})`, level);
		// Control ends with the share: nothing is left to drive.
		if (this.#human && !this.#screen?.on) this.setHumanControl(false);
		this.#armShareIdle();
	}

	/** The share's encoder and sources go once nothing is on or starting. */
	#dropIdleScreen(): void {
		if (this.#share.browser || this.#share.computer || this.#browserStarting) return;
		this.#stopScreenRoom();
		this.#screen?.stop();
		this.#screen = undefined;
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
				tabs: (tabs, shown, history) => {
					if (this.#screen === share) bridge.send({ type: "tabs", tabs, ...(shown ? { shown } : {}), ...history });
				},
				h264: accessUnit => {
					if (this.#screen !== share) return;
					this.#screenRoom?.push(accessUnit);
					if (!this.#screenDirect) bridge.sendH264(accessUnit, "screen");
				},
				failed: (source, reason, relaunch) =>
					this.#guard(() => {
						if (this.#screen !== share || this.#bridge !== bridge) return;
						// Only the failed source goes off; the other keeps running.
						if (source === "browser") {
							share.stopBrowser();
							if (relaunch && this.#share.browser && this.#browserRelaunches < BROWSER_RELAUNCHES) this.#relaunchBrowser(bridge, share, reason, relaunch);
							else this.#setShared(bridge, { browser: false }, `failed: ${reason}`, "warning");
						} else {
							share.setDisplay(undefined);
							this.#stopDesktop();
							this.#setShared(bridge, { computer: false }, `failed: ${reason}`, "warning");
						}
					}),
			},
		);
		this.#screen = share;
		this.#startScreenRoom();
		return share;
	}

	/** The shared browser died mid-call: a new Chromium on the same CDP port (so the agent's `app:` URL
	 *  still reaches it) and the page it showed; the share stays on. Off only if that fails too. */
	#relaunchBrowser(bridge: BridgeAudio, share: ScreenShare, reason: string, from: BrowserRelaunch): void {
		this.#browserRelaunches += 1;
		this.#notify(`uRun Live browser share failed (${reason}); relaunching${from.page ? ` on ${from.page}` : ""}`, "warning");
		const current = () => this.#screen === share && this.#bridge === bridge && this.#share.browser;
		const run = this.#shareQueues.browser.then(async () => {
			if (!current()) return;
			const found = findChromium();
			if (!found) throw new Error("no Chromium for the shared screen");
			const chrome = localChromium(found) ?? found;
			this.#browserStarting = true;
			try {
				// The old port can still be held for a moment; any free one beats no browser.
				await share.startBrowser(chrome, from.page, from.port).catch(() => (current() ? share.startBrowser(chrome, from.page) : undefined));
			} finally {
				this.#browserStarting = false;
			}
			if (current()) this.#notify(`uRun Live browser share relaunched at ${share.cdpUrl}${from.page ? ` on ${from.page}` : ""}`, "info");
		});
		this.#shareQueues.browser = run.catch((error: unknown) => {
			if (!current()) return;
			share.stopBrowser();
			this.#setShared(bridge, { browser: false }, `failed: ${reason}; relaunch failed: ${error instanceof Error ? error.message : String(error)}`, "warning");
		});
	}

	#stopDesktop(): void {
		if (!this.#desktop) return;
		this.#desktop.stop();
		this.#desktop = undefined;
		void useDisplay(undefined);
	}

	/** With a share on and the coding agent idle, each share turns off after SHARE_IDLE_MS unused,
	 *  except a browser showing a page someone opened: the caller is looking at it. */
	#armShareIdle(): void {
		clearTimeout(this.#shareIdleTimer);
		this.#shareIdleTimer = undefined;
		if ((!this.#share.browser && !this.#share.computer) || this.#human) return;
		this.#shareIdleTimer = setTimeout(() => {
			this.#shareIdleTimer = undefined;
			if (this.#ctx && !this.#ctx.isIdle()) return;
			const why = `idle ${SHARE_IDLE_MS / 1000} s`;
			if (this.#share.browser && !this.#screen?.showsPage) this.setShare("browser", false, why).catch(() => {});
			if (this.#share.computer) this.setShare("computer", false, why).catch(() => {});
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

	#setAgentState(state: AgentState): void {
		if (state === this.#agentState) return;
		this.#agentState = state;
		if (this.#bridgeReady) this.#bridge?.send({ type: "agent", state });
	}

	/** The voices the page can pick and the one speaking (after `ready`, and after every pick). */
	#sendVoices(): void {
		if (!this.#bridgeReady) return;
		this.#bridge?.send({ type: "voices", voices: VOICES, voice: this.voice });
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
		this.#syncSessionVoice();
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

	/** The voice session's room (or its fresh token): the page gets the viewer token, the screen publisher its own. */
	#onRoom(media: MediaEvent | undefined): void {
		if (!media || !this.#bridge) return;
		if (media.grant.room !== this.#room?.grant.room) {
			this.#screenDirect = false;
			this.#voiceDirect = false;
		}
		this.#room = media;
		if (this.#bridgeReady) {
			const { url, gen, room } = media.grant;
			this.#bridge.send({ type: "room", url, token: media.viewerToken, gen, room, expiresAt: media.expiresAt });
		}
		if (this.#screenRoom) this.#screenRoom.grant(media.grant);
		else this.#startScreenRoom();
	}

	/** On voice direct, tells the page whether to play the session's voice: not while the avatar's own voice speaks for it. */
	#syncSessionVoice(): void {
		if (!this.#voiceDirect) return;
		const on = !(this.#video?.running && this.#avatarVoice);
		if (on === this.#sessionVoiceOn) return;
		this.#sessionVoiceOn = on;
		this.#bridge?.send({ type: "session-voice", on });
	}

	/** Starts publishing the shared screen into the voice session's room, once both exist; without the tap's SDK it stays on the bridge. */
	#startScreenRoom(): void {
		const room = this.#room;
		if (!room || !this.#screen || this.#screenRoom || avatarVideoProblem()) return;
		const publisher: ScreenRoom = ScreenRoom.start(room.grant, (reason, failed) =>
			this.#guard(() => {
				if (publisher !== this.#screenRoom) return;
				// The bridge carries the screen again; the next room token retries the room.
				this.#screenRoom = undefined;
				this.#screenDirect = false;
				if (failed) this.#notify(`uRun Live screen room publish ended: ${reason}`, "warning");
			}),
		);
		this.#screenRoom = publisher;
	}

	#stopScreenRoom(): void {
		this.#screenRoom?.stop();
		this.#screenRoom = undefined;
		this.#screenDirect = false;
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
				this.#syncSessionVoice();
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
		this.#syncSessionVoice();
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
