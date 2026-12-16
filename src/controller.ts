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
 *   ⚡ fast mode (`session.fast`): Sense hears the caller first (front-door.ts) and, from the first
 *     intent it routes to the agent, the same session hears the caller as the planner (executor.ts),
 *     whose reply text is a task program that runs on the shown screen as it streams; the shared
 *     screen --> the session's SFU room (stream "screen"); the session's `act` calls --> the shown
 *     screen (act.ts), `overlay` calls --> the page; the caller taking control --> the running act
 *     stops, `session.user_preempt`
 *
 * Video rides beside the voice session and never restarts it: the GPT-Live session id is the same
 * before, during and after video on/off. A voice pick restarts it: the voice agent fixes a session's
 * voice and model at `session.start` (GPT-Live refuses them in `session.update`), so the call moves to
 * a new session, and the bridge stays up. The call starts on the voice agent (`voice-agent`); the first
 * ⚡ on moves it to `s2s-fastmode` the same way (its pool is small: no seat within FAST_SEAT_MS and ⚡
 * stays off), and from then on ⚡ switches that session's prompt and turn detection in place (`fastUpdate`).
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { SessionEvent } from "@urun-sh/sense";
import { type Act, framePath, parseAct } from "./act";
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
import { checkOnPage, runDomStep } from "./dom";
import { Executor, PLANNER_MODEL, type Surface } from "./executor";
import { FrontDoor, openSense } from "./front-door";
import { parseOverlay } from "./overlay";
import { Marks, PLANNER_INSTRUCTIONS, type StepAction, timeNow } from "./program";
import { agentFinalMessage, claimedAnswerMessage, HUMAN_CONTROL_BLOCK, HUMAN_TOOK_CONTROL, humanGaveBackMessage, liveInstructions, voiceRequestPrompt } from "./prompts";
import { copyChromium, findChromium, localChromium, SCREEN_HEIGHT, SCREEN_WIDTH, ScreenShare, screenShareProblem } from "./screen";
import { ScreenRoom } from "./screen-room";
import { SkillStore } from "./skill-store";
import { type EscalationRequest, skillReadyMessage, skillRequestPrompt } from "./skill-escalation";
import { type SkillContext, SkillLibrary, shownContext } from "./skills";
import { callSource, type ParamValue } from "./module";
import {
	chunkText,
	contextAppend,
	DEFAULT_MODEL,
	fastUpdate,
	functionCallOutput,
	inputAudioAppend,
	inputMute,
	type RoomGrant,
	type ServerEvent,
	type SessionConfig,
	TranscriptTracker,
	transcriptItem,
	userImageItem,
	userPreempt,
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
/** The first ⚡ on waits this long for an s2s-fastmode seat; then ⚡ is unavailable and the call stays where it is. */
const FAST_SEAT_MS = 10_000;
/** ⚡ fast mode's Sense: one yes/no question about a still of the shown screen (`/v1/systemone`). */
const SENSE_MODEL = "sense-latest";
/** Planner audio after this long a gap is a new turn the front door handed it: it opens with the wall clock. */
const PLANNER_TURN_GAP_MS = 1_000;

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
	/** ⚡ fast mode: the call's session is the planner (executor.ts), sees the shared screen in its room and acts on it. Off until the caller or `/urun-live fast` turns it on. */
	#fast = false;
	/** The call's session's model: the voice agent until the first ⚡ on moves the call to s2s-fastmode, for good. */
	#model = DEFAULT_MODEL;
	/** The voice session's SFU room, from its latest `session.media`: the screen publishes there while fast mode is on. */
	#room: RoomGrant | undefined;
	#screenRoom: ScreenRoom | undefined;
	/** The session's acts run one at a time, in the order called. */
	#actQueue: Promise<void> = Promise.resolve();
	/** Stops the running act: the caller took the screen, or fast mode or the call ended. */
	#acting: AbortController | undefined;
	/** ⚡ fast mode's executor: runs the planner's programs on the shown screen as they stream. */
	#executor: Executor | undefined;
	/** ⚡ fast mode's overlay marks the planner's programs drew on the caller's page. */
	#marks = new Marks();
	/** ⚡ fast mode's front door: Sense hears the caller and hands the planner the turns meant for it. */
	#frontDoor: FrontDoor | undefined;
	/** ⚡ fast mode's saved skills (skills.ts), and where the shared tab was when a turn last began. */
	#skills: SkillLibrary | undefined;
	#skillsDir: string | undefined;
	#skillContext: SkillContext = {};
	/** The skills section the planner's prompt carries now. */
	#skillsPrompted = "";
	/** The local agent is writing a skill: what the library held when it was asked, and whether a try already ran the task. */
	#escalation: { before: Map<string, string>; ran: boolean } | undefined;
	/** ⚡ fast mode's Dexter session, held while fast mode is on: plays the planner's dexter() steps. */
	#dexter: HeldDexter | undefined;
	/** dexter() drags the page saw released on their drop target: the page confirms them, not Sense. */
	#droppedOnTarget = new WeakSet<StepAction>();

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
		this.#model = DEFAULT_MODEL;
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
			if (await this.#switchSession(this.#fast, voice)) this.#voice = voice;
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

	/**
	 * The session config for a session that replaces the call's: on the call's model, in `voice`, seeded
	 * with the transcript so far. ⚡ on: on s2s-fastmode, as the planner (executor.ts) with `pass_through`.
	 */
	#sessionConfig(fast: boolean, voice: string | undefined): SessionConfig {
		const config: SessionConfig = {
			model: fast ? PLANNER_MODEL : this.#model,
			instructions: liveInstructions(Boolean(this.#bridge)),
			voice,
			input: this.#transcript.map(line => (line.startsWith("you: ") ? transcriptItem("user", line.slice(5)) : transcriptItem("assistant", line.slice(6)))),
		};
		return fast ? { ...config, instructions: PLANNER_INSTRUCTIONS, fast: true, turnDetection: "pass_through" } : config;
	}

	/**
	 * Moves the call to a new session (`#sessionConfig`); the bridge, mute, video and the coding
	 * agent's open requests carry over, and the screen publishes into the new session's room once it
	 * names one. False when the call ended or restarted meanwhile; throws when the session did not start
	 * (within `seatMs`, when given).
	 */
	async #switchSession(fast: boolean, voice: string | undefined, seatMs?: number): Promise<boolean> {
		const old = this.#connection;
		const credentials = this.#credentials;
		if (!old?.open || !credentials) return false;
		const config = this.#sessionConfig(fast, voice);
		const next = await this.#connect(credentials, config, seatMs);
		if (this.#connection !== old) {
			next.close();
			return false;
		}
		this.#model = config.model;
		for (const id of this.#open) this.#carried.add(id);
		this.#connection = next;
		this.#stopScreenRoom();
		this.#room = undefined;
		if (this.#micMuted) next.send(inputMute(true));
		old.close();
		return true;
	}

	/** Opens one GPT-Live session; its events count only while it is the call's session. Rejects when none starts within `seatMs`, when given. */
	async #connect(credentials: UrunCredentials, config: SessionConfig, seatMs?: number): Promise<LiveConnection> {
		const seat = new AbortController();
		const timer = seatMs === undefined ? undefined : setTimeout(() => seat.abort(new Error(`no ${config.model} seat within ${seatMs / 1000} s`)), seatMs);
		let connection: LiveConnection | undefined;
		try {
			connection = await LiveConnection.connect(
				{
					url: liveWebSocketUrl(credentials.baseUrl),
					apiKey: credentials.apiKey,
					config,
					onQueued: (position, depth) => this.#status(`queued ${position ?? "?"}/${depth ?? "?"}…`),
					signal: seat.signal,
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
		} catch (error) {
			throw seat.signal.aborted ? seat.signal.reason : error;
		} finally {
			clearTimeout(timer);
		}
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

	/** Where ⚡ fast mode's skill library lives (`homeSkillsDir`); without one nothing is saved or called. */
	setSkillsDir(dir: string): void {
		this.#skillsDir = dir;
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
		const escalation = this.#escalation;
		if (escalation && this.#skills) {
			// The local agent was writing a skill, not answering the caller: the planner continues.
			this.#escalation = undefined;
			this.#skills.escalator.finish();
			this.#connection?.send(userTextItem(skillReadyMessage(this.#skills.changedSince(escalation.before), escalation.ran, text)));
			return;
		}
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
				this.#pushLine("urun", event.delta);
				this.#bridge?.send({ type: "transcript", who: "bot", text: event.delta });
				this.#executor?.feed(event.delta);
				this.#lastBotSpeechAt = Date.now();
				if (this.#director && !this.#fast) this.#onBotSpeech(this.#director, event.delta);
				break;
			case "session.output_audio.delta": {
				// Fast mode's planner speaks its program; the caller never hears it.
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
			case "session.function_call":
				this.#onFunctionCall(event.callId, event.name, event.arguments);
				break;
			case "session.delegation.created":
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

	/** The caller's mic: with fast mode on, to Sense's front door, which passes the planner its turns; else to the session. */
	#hear(pcm: Uint8Array): void {
		if (this.#frontDoor) this.#frontDoor.hear(pcm);
		else this.#connection?.send(inputAudioAppend(pcm));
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
		this.#stopFast();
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
	 * ⚡ fast mode on or off (`/urun-live fast`, the page's ⚡ toggle). On: Sense hears the caller
	 * first (front-door.ts) and the call's session turns planner (executor.ts) from the first intent
	 * Sense routes to it; the shared screen publishes into its room, its programs run on the shown
	 * screen and its `act` and `overlay` calls run. Off: the running step stops and the session is the
	 * voice agent again. A failed move keeps the mode in force, and a failed ⚡ on shows the caller
	 * "⚡ unavailable". Either way the page hears the state now in force.
	 */
	setFast(on: boolean): void {
		this.#requireConnection();
		if (on === this.#fast || this.#switching) {
			this.#sendFast();
			return;
		}
		this.#switching = true;
		// Dexter's session opens alongside Sense and the planner's, and is ready by the first dexter() step.
		if (on) this.#holdDexter();
		else this.#stopFast();
		this.#status(on ? "starting fast mode…" : "ending fast mode…");
		let unavailable = false;
		void this.#moveFast(on)
			.then(
				switched => {
					if (switched) this.#fast = on;
				},
				(error: unknown) => {
					unavailable = on;
					this.#notify(`uRun Live fast mode stays ${this.#fast ? "on" : "off"}: ${error instanceof Error ? error.message : String(error)}`, "warning");
				},
			)
			.finally(() =>
				this.#guard(() => {
					this.#switching = false;
					if (this.#fast) this.#startFast();
					else this.#releaseDexter();
					this.#armShareIdle();
					this.#status(unavailable ? "⚡ unavailable" : this.#idleStatus());
					this.#sendFast();
				}),
			);
	}

	/**
	 * Turns the call's session into fast mode's planner, behind Sense's front door, or back into the voice
	 * agent. On s2s-fastmode that is a `session.update` in place; the first ⚡ on moves a voice-agent call
	 * there, with its transcript, if a seat comes within FAST_SEAT_MS. False when the call ended or
	 * restarted meanwhile; throws when the session did not start.
	 */
	async #moveFast(on: boolean): Promise<boolean> {
		const credentials = this.#credentials;
		if (!credentials) return false;
		if (!on) {
			this.#connection?.send(fastUpdate(false, liveInstructions(Boolean(this.#bridge))));
			return true;
		}
		this.#skillsPrompted = "";
		const sense = openSense(normalizeBaseUrl(credentials.baseUrl), credentials.apiKey);
		// Each turn the front door hands the planner opens with the wall clock, for "set it to the current time".
		let lastAudio = 0;
		const door = new FrontDoor({
			sense,
			planner: pcm => {
				if (Date.now() - lastAudio > PLANNER_TURN_GAP_MS) {
					this.#connection?.send(userTextItem(timeNow(new Date())));
					const skills = this.#skills?.promptSection(this.#skillContext) ?? "";
					// In the prompt, not a user message: measured on the voice agent, a skill list sent as a message is not called (0 of 6), one in the instructions is (4 of 4).
					if (skills !== this.#skillsPrompted) {
						this.#skillsPrompted = skills;
						this.#connection?.send(fastUpdate(true, skills ? `${PLANNER_INSTRUCTIONS}\n\n${skills}` : PLANNER_INSTRUCTIONS));
					}
					void this.#refreshSkillContext();
				}
				lastAudio = Date.now();
				this.#connection?.send(inputAudioAppend(pcm));
			},
			log: line => this.#notify(line, "info"),
		});
		try {
			if (this.#model === PLANNER_MODEL) this.#connection?.send(fastUpdate(true, PLANNER_INSTRUCTIONS));
			else if (!(await this.#switchSession(true, this.#voice, FAST_SEAT_MS))) {
				this.#closeFrontDoor(door);
				return false;
			}
		} catch (error) {
			this.#closeFrontDoor(door);
			throw error;
		}
		this.#frontDoor = door;
		// The SDK redials a lane that ends on its own; `redial_failed` is the end of Sense.
		sense.onEvent((event: SessionEvent) =>
			this.#guard(() => {
				if (this.#frontDoor !== door || event.type !== "redial_failed") return;
				this.#notify(`uRun Live fast mode ends: Sense is unavailable (${event.message ?? "no reason"}).`, "warning");
				this.setFast(false);
			}),
		);
		return true;
	}

	#closeFrontDoor(door: FrontDoor): void {
		door.close().catch((error: unknown) => this.#notify(`uRun Live: closing Sense failed: ${error instanceof Error ? error.message : String(error)}`, "warning"));
	}

	/** Fast mode's parts on the planner session: the screen in its room, the executor and the held Dexter session. */
	#startFast(): void {
		const problem = avatarVideoProblem();
		if (problem) this.#notify(`uRun Live fast mode: the session cannot see the screen: ${problem}`, "warning");
		this.#startScreenRoom();
		this.#holdDexter();
		this.#skills ??= this.#skillsDir ? new SkillLibrary(new SkillStore(this.#skillsDir, line => this.#notify(`uRun Live skills: ${line}`, "warning")), { log: line => this.#notify(line, "info"), onEscalate: request => this.#askOmp(request) }) : undefined;
		void this.#refreshSkillContext();
		this.#executor ??= new Executor({
			surface: () => this.#surface(),
			sense: until => this.#sense(until),
			wake: text => this.#connection?.send(userTextItem(text)),
			onDone: () => this.#notify("uRun Live fast mode: the task is done.", "info"),
			log: line => this.#notify(line, "info"),
			skills: () => this.#skills?.begin(this.#skillContext),
		});
	}

	/** The planner cannot, or a step keeps failing: asks the local omp agent to write a skill, as a user message like a voice request. The planner hears when it finishes (onAgentFinished). */
	#askOmp(request: EscalationRequest): void {
		const library = this.#skills;
		const ctx = this.#ctx;
		if (!library || !ctx || !this.#skillsDir || this.#open.length > 0) {
			library?.escalator.finish();
			this.#connection?.send(userTextItem("[fast loop] the local agent is busy and cannot write a skill now. Tell the caller in one short answer(...) line."));
			return;
		}
		this.#escalation = { before: library.snapshot(), ran: false };
		this.#pi.sendUserMessage(skillRequestPrompt(request, this.#skillsDir, library.skills().map(skill => skill.name)), ctx.isIdle() ? undefined : { deliverAs: "steer" });
	}

	/** The `urun_live_skill` tool, for the local agent writing a skill: `check` a folder, or `try` the skill on the shared screen (it feeds the call to the executor and answers when the program ends). */
	async skillTool(action: "check" | "try", name: string, args: Record<string, ParamValue> = {}): Promise<string> {
		const library = this.#skills;
		if (!library) return "Fast mode is off: there is no skill library to check against.";
		const problem = library.inspect(name);
		if (action === "check" || !problem.startsWith("ok")) return problem;
		const executor = this.#executor;
		if (!executor) return "Fast mode is off: the skill cannot run on the screen.";
		const ended = Promise.withResolvers<string>();
		const stop = library.onTask(task => ended.resolve(task.ok ? "worked: the program ended with its end state confirmed" : `did not work: step "${task.failedStep}" ${task.why ?? "failed"}`));
		const timer = setTimeout(() => ended.resolve("timed out after 90 s: the program is still running"), 90_000);
		executor.feed(callSource(name, args));
		try {
			const result = await ended.promise;
			if (this.#escalation && result.startsWith("worked")) this.#escalation.ran = true;
			return result;
		} finally {
			clearTimeout(timer);
			stop();
		}
	}

	/** The shared tab's URL, for ranking skills: read in the background, so a turn's skills use the screen as of the turn before. */
	async #refreshSkillContext(): Promise<void> {
		this.#skillContext = await shownContext(await this.#screen?.browserTab());
	}

	#stopFast(): void {
		const door = this.#frontDoor;
		this.#frontDoor = undefined;
		if (door) this.#closeFrontDoor(door);
		this.#executor?.stop();
		this.#executor = undefined;
		this.#marks = new Marks();
		this.#acting?.abort();
		this.#stopScreenRoom();
		this.#releaseDexter();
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

	/** The shown screen as the executor drives it: dom steps on the shared browser's page, keys, the pointer and dexter() gestures on either source, overlays on the caller's page. */
	#surface(): Surface | undefined {
		const screen = this.#screen?.on ? this.#screen : undefined;
		if (!screen) return undefined;
		return {
			run: action => this.#runStep(action),
			check: async (action, until, timeoutMs) => {
				// A drag the page saw land on its drop target is confirmed; Sense confirms any other gesture.
				if (action.kind === "dexter") return this.#droppedOnTarget.has(action) || undefined;
				const tab = await screen.browserTab();
				return tab ? checkOnPage(tab, action, until, timeoutMs) : undefined;
			},
		};
	}

	async #runStep(action: StepAction): Promise<void> {
		switch (action.kind) {
			case "keys.press":
				return this.#runAct({ kind: "key", keys: [action.key] });
			case "keys.type":
				return this.#runAct({ kind: "type", text: action.text });
			case "pointer.click":
				return this.#runAct({ kind: "click", x: action.x, y: action.y });
			case "pointer.double_click":
				return this.#runAct({ kind: "double_click", x: action.x, y: action.y });
			case "pointer.drag":
				return this.#runAct({ kind: "drag", path: [{ x: action.x1, y: action.y1 }, { x: action.x2, y: action.y2 }] });
			case "browser.go":
				return this.#runAct({ kind: "navigate", url: action.url });
			case "dexter":
				return this.#runDexter(action);
			case "overlay": {
				const bridge = this.#bridgeReady ? this.#bridge : undefined;
				if (!bridge) throw new Error("no call page to draw on");
				for (const overlay of this.#marks.apply(action.op)) bridge.send({ type: "overlay", ...overlay });
				return;
			}
		}
		await this.#onScreen(async (screen, signal) => {
			const tab = await screen.browserTab();
			if (!tab) throw new Error(`${action.kind} needs the shared browser`);
			await runDomStep(tab, action, signal);
		});
	}

	/**
	 * Plays a dexter() step through the held Dexter session on the shown screen. A drag on the browser
	 * whose drop target the page shows fails when it was released off it.
	 */
	async #runDexter(action: Extract<StepAction, { kind: "dexter" }>): Promise<void> {
		await this.#onScreen(async (screen, signal) => {
			const dexter = this.#dexter;
			if (!dexter) throw new Error("fast mode holds no Dexter session");
			const tab = await screen.browserTab();
			const display = screen.shown === "desktop" ? this.#desktop?.display : undefined;
			if (!tab && !display) throw new Error("no screen is shared");
			const result = await dexter.play(action.instruction, tab ? await browserDexterScreen(tab) : await desktopDexterScreen(display as string), signal);
			this.#notify(`uRun Live dexter: ${result.how} in ${result.ms} ms (first move ${result.firstMoveMs ?? "-"} ms, ${result.moves} moves).`, "info");
			const target = dropTarget(action.instruction);
			const drop = tab && target && result.release ? await dropOnPage(tab, target, result.release) : undefined;
			if (drop && !drop.on) throw new Error(`the drag was released at (${drop.x}, ${drop.y}) on "${drop.under}", not on "${target}"`);
			if (drop) this.#droppedOnTarget.add(action);
		});
	}

	/** Sense's yes or no to `until` on a fresh still of the shown screen. */
	async #sense(until: string): Promise<boolean> {
		const credentials = this.#credentials;
		const jpeg = await this.#screen?.snapshot();
		if (!credentials || !jpeg) return false;
		const response = await fetch(`${normalizeBaseUrl(credentials.baseUrl)}/v1/systemone`, {
			method: "POST",
			headers: { authorization: `Bearer ${credentials.apiKey}`, "content-type": "application/json" },
			body: JSON.stringify({
				model: SENSE_MODEL,
				state: "",
				questions: { q: { type: "noul", instructions: until } },
				media: [{ type: "image", data: `data:image/jpeg;base64,${jpeg}` }],
			}),
		});
		if (!response.ok) throw new Error(`Sense answered ${response.status}`);
		const body = (await response.json()) as { answers?: { q?: { choice?: unknown } } };
		return body.answers?.q?.choice === "true";
	}

	/** A session function call: ⚡ fast mode's `act` and `overlay`. With fast mode off none is answered, as before it existed. */
	#onFunctionCall(callId: string, name: string, args: Record<string, unknown>): void {
		const connection = this.#connection;
		if (!this.#fast || !connection) return;
		if (name === "overlay") {
			const overlay = parseOverlay(args);
			const bridge = this.#bridgeReady ? this.#bridge : undefined;
			if (typeof overlay !== "string") bridge?.send({ type: "overlay", ...overlay });
			const error = typeof overlay === "string" ? overlay : bridge ? undefined : "no call page to draw on";
			connection.send(functionCallOutput(callId, error ? { ok: false, error } : { ok: true }));
			return;
		}
		if (name !== "act") {
			connection.send(functionCallOutput(callId, { ok: false, error: `unknown function ${name}` }));
			return;
		}
		this.#actQueue = this.#actQueue.then(async () => {
			const started = Date.now();
			const error = await this.#act(args).then(
				() => undefined,
				(failure: unknown) => (failure instanceof Error ? failure.message : String(failure)),
			);
			connection.send(functionCallOutput(callId, { ok: !error, ...(error ? { error } : {}), ms: Date.now() - started }));
		});
	}

	/** Runs one act on the shown screen; the page's cursor shows where. */
	async #act(args: Record<string, unknown>): Promise<void> {
		const act = parseAct(args);
		if (typeof act === "string") throw new Error(act);
		await this.#runAct(act);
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

	/** The caller took the screen while fast mode is on: the running act stops and the session hears why. */
	#preempt(): void {
		this.#acting?.abort();
		this.#connection?.send(userPreempt(Date.now()));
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
