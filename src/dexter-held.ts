/**
 * ⚡ fast mode's held Dexter: one `dexter` hub session (dexter.ts) open for as long as fast mode is,
 * and the executor's `dexter(instruction)` steps played through it on the shared screen.
 *
 * The session opens when fast mode turns on, alongside Sense's, and gets ready
 * before any step needs it: config, a view of the whole VIEW-sized screen, and a warmup on a blank
 * still. While no step plays, a keepalive and the same view go up every KEEPALIVE_MS, so the
 * connection carries traffic both ways. Traffic does not keep a `dexter` hub session, though: on prod
 * lax each one stops answering about 2 minutes after it starts running and is ended at about 2.5,
 * idle or not. So the hold renews it: RENEW_MS after a session runs, the next one opens beside it and
 * takes over once ready and no step plays on the old one, which is then terminated. A dropped
 * connection opens a new session, and a failed open retries with backoff. close() (fast mode off,
 * the call over) terminates every session of the hold, and nothing reopens after it. A hold with no
 * call attached (`attached`) for IDLE_MS closes itself: whatever the call's end missed, a hold nobody
 * is on does not renew forever.
 *
 * A step is upstream's pointer play (vla_client 959f53a `Play` and `StepPlayer`, EndRule.RELEASE).
 * First `session_begin` and the instruction go up. Then at control_hz the newest still and the
 * pointer's state go up as obs, asking for rows every request_stride frames. The rows Dexter answers
 * play frame by frame, and a button is held while its value passes button_threshold. The gesture
 * ends when a held button is released, or when rows marked `complete` have played. Rows marked
 * `impossible`, ANSWER_TIMEOUT_MS without an answer, or GESTURE_TIMEOUT_MS overall fail it. Either
 * way the buttons are released and `session_end` goes up.
 *
 * The screen is the shared browser's shown tab (CDP stills and mouse events) or the call desktop
 * (an ffmpeg x11grab stream and XTest); both are scaled to VIEW for Dexter. On the browser, a drag
 * onto a target the page names (dropOnPage) is checked against the element under its release.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

import type { BrowserTab } from "./act";
import { type DexterOptions, DexterSession, PROTOCOL_VERSION, type Rect, type Row, type ServerMessage } from "./dexter";
import { X11Input } from "./x11-input";

/** What Dexter sees: the 1280x720 capture it serves natively, the screen scaled to it. */
export const VIEW = { w: 1280, h: 720 } as const;
const VIEW_RECT: Rect = { x: 0, y: 0, w: VIEW.w, h: VIEW.h };
export const KEEPALIVE_MS = 20_000;
/** A hold with no call attached this long closes, checked each keepalive. */
export const IDLE_MS = 60_000;
/** A session's age, from running, at which the hold opens its replacement: well before Dexter stops answering. */
export const RENEW_MS = 90_000;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const REPLY_MS = 10_000;
/** The first warmup on a connection runs the model once, after its compile on a fresh worker. */
const WARMUP_MS = 120_000;
/** A step waits this long for a session still opening. */
const READY_MS = 30_000;
const ANSWER_TIMEOUT_MS = 10_000;
const GESTURE_TIMEOUT_MS = 20_000;
/** Closes that end the hold: Dexter refused the client (4400) or its key (4401). */
const FATAL_CLOSES = new Set([4400, 4401]);
const JPEG_QUALITY = 80;

type ServerConfig = Extract<ServerMessage, { type: "server_config" }>;
type Actions = Extract<ServerMessage, { type: "actions" }>;

/** The slice of a DexterSession the hold uses. */
export type DexterLink = Pick<DexterSession, "id" | "send" | "onMessage" | "onClose" | "close">;

/** The screen a step plays on, in fractions of it. */
export interface DexterScreen {
	/** Starts streaming stills of the screen, VIEW-sized JPEGs; `newest()` is undefined before the first. */
	watch(): { newest(): Uint8Array | undefined; stop(): void };
	/** Moves the pointer to (x, y), holds the buttons as given, then scrolls `ticks` wheel notches (positive up). */
	pointer(x: number, y: number, left: boolean, right: boolean, ticks: number): Promise<void>;
	close(): void;
}

/** One step's timings: from session_begin, to the first pointer event, the first press and the release. */
export interface DexterResult {
	how: "released" | "complete";
	ms: number;
	firstMoveMs?: number;
	pressMs?: number;
	releaseMs?: number;
	/** Where the button was released, in fractions of the screen. */
	release?: [number, number];
	moves: number;
	/** From each obs that asked for rows to the rows read from it. */
	rttMs: number[];
	inferenceMs: number[];
}

export interface HeldDexterOptions {
	apiKey: string;
	/** The hub that runs the `dexter` app; DexterSession's default when unset. */
	hubUrl?: string;
	log: (line: string) => void;
	/** A call is attached to the hold: false for {@link idleMs} closes it. */
	attached: () => boolean;
	/** Opens one connection; {@link DexterSession.open} unless a test stands in. */
	open?: (options: DexterOptions) => Promise<DexterLink>;
	keepaliveMs?: number;
	renewMs?: number;
	idleMs?: number;
}

/** One ready connection: replies routed to whoever waits for them, `actions` to the playing step. */
class Link {
	readonly session: DexterLink;
	/** When the hub session ran and its streams opened. */
	readonly openedAt = Date.now();
	config: ServerConfig | undefined;
	/** Resolves with the close code and reason once the connection ends. */
	readonly ended: Promise<{ code: number; reason: string }>;
	actions: ((message: Actions) => void) | undefined;
	#waiting: { types: string[]; resolve: (message: ServerMessage) => void; reject: (error: Error) => void }[] = [];
	#closed: Error | undefined;

	constructor(session: DexterLink) {
		this.session = session;
		const ended = Promise.withResolvers<{ code: number; reason: string }>();
		this.ended = ended.promise;
		session.onMessage(message => {
			if (message.type === "actions") return this.actions?.(message);
			const at = this.#waiting.findIndex(waiter => waiter.types.includes(message.type));
			if (at >= 0) this.#waiting.splice(at, 1)[0].resolve(message);
		});
		session.onClose((code, reason) => {
			this.#closed = new Error(`the dexter connection closed (${code} ${reason})`);
			for (const waiter of this.#waiting.splice(0)) waiter.reject(this.#closed);
			ended.resolve({ code, reason });
		});
	}

	get closed(): boolean {
		return this.#closed !== undefined;
	}

	/** The next message of one of `types`, failing after `timeoutMs` or when the connection closes. */
	async expect(types: string[], timeoutMs: number): Promise<ServerMessage> {
		if (this.#closed) throw this.#closed;
		const reply = Promise.withResolvers<ServerMessage>();
		const waiter = { types, resolve: reply.resolve, reject: reply.reject };
		this.#waiting.push(waiter);
		const timer = setTimeout(() => {
			this.#waiting = this.#waiting.filter(other => other !== waiter);
			reply.reject(new Error(`dexter sent no ${types.join(" or ")} in ${timeoutMs / 1000} s`));
		}, timeoutMs);
		try {
			return await reply.promise;
		} finally {
			clearTimeout(timer);
		}
	}
}

/** The dexter session fast mode holds; see the file comment. */
export class HeldDexter {
	#options: HeldDexterOptions;
	#closed = false;
	#stop = new AbortController();
	/** The held connection, once ready: steps play on it. */
	#link: Link | undefined;
	/** Every connection opened and not closed yet: the held one, its replacement, the one it replaced. */
	#sessions = new Set<DexterLink>();
	#playing = false;
	/** The connection the playing step has. */
	#playingOn: Link | undefined;
	#keepalive: ReturnType<typeof setInterval>;
	#loop: Promise<void>;
	/** When a call was last attached. */
	#attachedAt = Date.now();

	constructor(options: HeldDexterOptions) {
		this.#options = options;
		this.#keepalive = setInterval(() => this.#beat(), options.keepaliveMs ?? KEEPALIVE_MS);
		this.#loop = this.#hold();
	}

	/** The hub session held now, when one is ready. */
	get sessionId(): string | undefined {
		return this.#link?.session.id;
	}

	/** Terminates every session of the hold; nothing reopens after it. */
	async close(): Promise<void> {
		this.#closed = true;
		clearInterval(this.#keepalive);
		this.#stop.abort();
		await Promise.all([...this.#sessions].map(session => this.#retire(session)));
		await this.#loop;
		this.#link = undefined;
	}

	/** Opens, holds, renews and reopens the connection until close(). */
	async #hold(): Promise<void> {
		const renewMs = this.#options.renewMs ?? RENEW_MS;
		let wait = RETRY_MS;
		while (!this.#closed) {
			let link: Link;
			try {
				link = await this.#connect();
			} catch (error) {
				if (this.#closed) return;
				this.#options.log(`uRun Live: Dexter did not open (${error instanceof Error ? error.message : String(error)}); retrying in ${wait / 1000} s.`);
				await sleep(wait, undefined, { signal: this.#stop.signal }).catch(() => {});
				wait = Math.min(wait * 2, MAX_RETRY_MS);
				continue;
			}
			wait = RETRY_MS;
			// A renewal takes over once no step plays on the connection it replaces, which is then terminated.
			const old = this.#link;
			while (old && !old.closed && this.#playingOn === old && !this.#closed) await sleep(50);
			if (this.#closed) return;
			this.#link = link;
			if (old) void this.#retire(old.session);
			const renew = sleep(Math.max(0, renewMs - (Date.now() - link.openedAt)), "renew" as const, { signal: this.#stop.signal }).catch(() => "closed" as const);
			const end = await Promise.race([link.ended, renew]);
			if (end === "renew") continue;
			if (this.#link === link) this.#link = undefined;
			if (this.#closed || end === "closed") return;
			if (FATAL_CLOSES.has(end.code)) {
				this.#options.log(`uRun Live: Dexter refused this client (${end.code} ${end.reason}); dexter steps fail until fast mode turns on again.`);
				return;
			}
			this.#options.log(`uRun Live: the dexter session dropped (${end.code} ${end.reason}); reopening.`);
		}
	}

	/** One session, ready: config, view and warmup answered. */
	async #connect(): Promise<Link> {
		const started = Date.now();
		const session = await (this.#options.open ?? DexterSession.open)({
			apiKey: this.#options.apiKey,
			hubUrl: this.#options.hubUrl,
			signal: this.#stop.signal,
			onCreated: id => this.#options.log(`uRun Live: Dexter session ${id} created; waiting for the hub to run it.`),
		});
		this.#sessions.add(session);
		const link = new Link(session);
		void link.ended.then(() => this.#sessions.delete(session));
		try {
			if (this.#closed) throw new Error("the hold closed");
			session.send({ type: "config", protocol_version: PROTOCOL_VERSION, package_version: "urun-live", platform: "linux", features: [] });
			const config = (await link.expect(["server_config"], REPLY_MS)) as ServerConfig;
			if (config.combine.name !== "play_steps" || !config.image_schedule.image_on_every_capture) throw new Error(`Dexter serves ${config.model ?? "a model"} this client cannot play (combine ${config.combine.name})`);
			link.config = config;
			await this.#view(link);
			session.send({ type: "warmup", frame: blankJpeg(VIEW.w, VIEW.h) });
			await link.expect(["warmup_done"], WARMUP_MS);
		} catch (error) {
			await this.#retire(session);
			throw error;
		}
		this.#options.log(`uRun Live: Dexter session ${session.id} ready in ${Date.now() - started} ms.`);
		return link;
	}

	/** Closes one connection, which terminates its hub session. */
	async #retire(session: DexterLink): Promise<void> {
		this.#sessions.delete(session);
		await session.close().catch((error: unknown) => this.#options.log(`uRun Live: terminating the dexter session failed: ${error instanceof Error ? error.message : String(error)}`));
		this.#options.log(`uRun Live: Dexter session ${session.id} closed.`);
	}

	async #view(link: Link): Promise<void> {
		link.session.send({ type: "view", display: VIEW_RECT, wanted: VIEW_RECT });
		const answer = await link.expect(["view_set", "view_refused"], REPLY_MS);
		if (answer.type === "view_refused") throw new Error(`Dexter refused the view: ${answer.reason}`);
		const { capture } = answer as Extract<ServerMessage, { type: "view_set" }>;
		if (capture.x !== 0 || capture.y !== 0 || capture.w !== VIEW.w || capture.h !== VIEW.h) throw new Error(`Dexter captures ${capture.w}x${capture.h}, not the whole ${VIEW.w}x${VIEW.h} view`);
	}

	/** Traffic both ways on an idle connection: a keepalive up, and a view whose view_set comes back down. Closes the hold once no call was attached for idleMs. */
	#beat(): void {
		if (this.#options.attached()) this.#attachedAt = Date.now();
		else if (Date.now() - this.#attachedAt >= (this.#options.idleMs ?? IDLE_MS)) {
			this.#options.log(`uRun Live: no call attached to the held Dexter session for ${Math.round((Date.now() - this.#attachedAt) / 1000)} s; terminating it.`);
			void this.close();
			return;
		}
		const link = this.#link;
		if (!link || this.#playing || link.closed) return;
		try {
			link.session.send({ type: "keepalive" });
		} catch {
			return;
		}
		this.#view(link).catch(() => {
			// A connection this fails on closes on its own; the hold reopens it.
		});
	}

	/** The ready connection, waiting up to READY_MS for one still opening. */
	async #ready(signal: AbortSignal): Promise<Link> {
		const deadline = Date.now() + READY_MS;
		for (;;) {
			if (this.#closed) throw new Error("fast mode's Dexter is closed");
			if (signal.aborted) throw new Error("preempted by the user");
			const link = this.#link;
			if (link && !link.closed) return link;
			if (Date.now() >= deadline) throw new Error(`Dexter is not ready after ${READY_MS / 1000} s`);
			await sleep(100);
		}
	}

	/** Plays one pointer instruction on `screen` (closed after); `signal` stops it. */
	async play(instruction: string, screen: DexterScreen, signal: AbortSignal): Promise<DexterResult> {
		if (this.#playing) {
			screen.close();
			throw new Error("another dexter step plays");
		}
		this.#playing = true;
		try {
			const link = await this.#ready(signal);
			this.#playingOn = link;
			return await new Gesture(link, screen, instruction).run(signal);
		} finally {
			this.#playing = false;
			this.#playingOn = undefined;
			screen.close();
		}
	}
}

interface Step {
	start: number;
	rows: Row[];
	/** The frame after which to ask again. */
	next: number;
	status: Actions["step_status"];
}

/** Two presses of one button in `rows`: the rows are played to their end before asking again. */
function pressesTwice(rows: Row[]): boolean {
	return [2, 3].some(column => rows.filter((row, i) => row[column] >= 0.5 && !(i > 0 && rows[i - 1][column] >= 0.5)).length >= 2);
}

/** One step played: upstream's Play over StepPlayer, frame by frame at control_hz. */
class Gesture {
	#link: Link;
	#config: ServerConfig;
	#screen: DexterScreen;
	#instruction: string;
	#id = crypto.randomUUID().replaceAll("-", "");
	#steps: Step[] = [];
	#inbox: Actions[] = [];
	#lastTicked = -1;
	#lastRequest: number | undefined;
	#requestAfter = 0;
	#awaiting = false;
	#requestedAt = new Map<number, number>();
	/** The pointer as last commanded, fractions of the screen; the screen's middle before the first. */
	#at: [number, number] = [0.5, 0.5];
	#held: [number, number] | undefined;
	#left = false;
	#right = false;
	#scroll = 0;
	#unreportedScroll = 0;
	#released = false;
	#ending: { how: "complete" | "impossible"; frame: number } | undefined;
	#began = 0;
	#lastAnswer = 0;
	#result: DexterResult = { how: "released", ms: 0, moves: 0, rttMs: [], inferenceMs: [] };

	constructor(link: Link, screen: DexterScreen, instruction: string) {
		this.#link = link;
		this.#config = link.config as ServerConfig;
		this.#screen = screen;
		this.#instruction = instruction;
	}

	async run(signal: AbortSignal): Promise<DexterResult> {
		const { session } = this.#link;
		const stills = this.#screen.watch();
		let began = false;
		let failure: Error | undefined;
		try {
			const firstStill = Date.now() + 2_000;
			while (!stills.newest()) {
				if (Date.now() >= firstStill) throw new Error("the screen sent no still");
				await sleep(10);
			}
			this.#link.actions = message => {
				if (message.session_id === this.#id) this.#inbox.push(message);
			};
			this.#began = Date.now();
			session.send({ type: "session_begin", session_id: this.#id });
			await this.#link.expect(["session_ready"], REPLY_MS);
			began = true;
			session.send({ type: "instruction", session_id: this.#id, text: this.#instruction, frame_id: 0 });
			const hz = this.#config.control_hz;
			const t0 = performance.now();
			this.#lastAnswer = Date.now();
			for (let last = -1; ; ) {
				if (signal.aborted) throw new Error("preempted by the user");
				if (this.#link.closed) throw new Error("the dexter connection dropped");
				const frame = Math.floor(((performance.now() - t0) / 1000) * hz);
				if (frame > last) {
					last = frame;
					if (await this.#frame(frame, (performance.now() - t0) / 1000, stills.newest() as Uint8Array)) break;
				}
				await sleep(Math.max(0, t0 + ((last + 1) * 1000) / hz - performance.now()));
			}
			this.#result.ms = Date.now() - this.#began;
			return this.#result;
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
			throw failure;
		} finally {
			stills.stop();
			this.#link.actions = undefined;
			await this.#tearDown(began, failure);
		}
	}

	/** One frame: new rows taken, the frame's row played, the obs sent. True once the gesture ended. */
	async #frame(frame: number, t: number, still: Uint8Array): Promise<boolean> {
		for (const message of this.#inbox.splice(0)) this.#take(message, frame);
		await this.#tick(frame);
		const request = this.#lastRequest === undefined || (!this.#awaiting && frame >= this.#requestAfter && frame - this.#lastRequest >= this.#config.image_schedule.request_stride);
		if (request) {
			this.#lastRequest = frame;
			this.#awaiting = true;
			this.#requestedAt.set(frame, performance.now());
		}
		const scroll = this.#unreportedScroll;
		this.#unreportedScroll = 0;
		const state: Row = [this.#at[0], this.#at[1], Number(this.#left), Number(this.#right), scroll];
		this.#link.session.send({ type: "obs", session_id: this.#id, frame: still, state, frame_id: frame, t, request });
		if (this.#released) return true;
		if (this.#ending && frame + 1 >= this.#ending.frame) {
			if (this.#ending.how === "impossible") throw new Error("Dexter found the instruction impossible");
			this.#result.how = "complete";
			return true;
		}
		if (Date.now() - this.#lastAnswer >= ANSWER_TIMEOUT_MS) throw new Error(`Dexter gave no answer for ${ANSWER_TIMEOUT_MS / 1000} s`);
		if (Date.now() - this.#began >= GESTURE_TIMEOUT_MS) throw new Error(`the gesture did not end in ${GESTURE_TIMEOUT_MS / 1000} s`);
		return false;
	}

	#take(message: Actions, frame: number): void {
		this.#lastAnswer = Date.now();
		const asked = this.#requestedAt.get(message.read_frame_id);
		if (asked !== undefined) {
			this.#requestedAt.delete(message.read_frame_id);
			this.#result.rttMs.push(Math.round(performance.now() - asked));
		}
		this.#result.inferenceMs.push(message.inference_ms);
		const start = Math.max(frame, ...this.#steps.map(step => step.start + step.rows.length));
		const offset = message.first_frame_id - message.read_frame_id;
		const next = pressesTwice(message.rows) ? start + message.rows.length : start + Math.max(1, message.rows.length - offset);
		const step: Step = { start, rows: message.rows, next, status: message.step_status };
		this.#steps = [...this.#steps.filter(kept => kept.start + kept.rows.length > frame), step];
		this.#awaiting = false;
		this.#requestAfter = next;
		if (!this.#ending && (step.status === "complete" || step.status === "impossible")) this.#ending = { how: step.status, frame: start + step.rows.length };
	}

	/** Plays `frame`'s row; rows of frames missed since the last tick play first when they carry input. */
	async #tick(frame: number): Promise<void> {
		for (let missed = this.#lastTicked + 1; missed < frame; missed++) {
			const row = this.#row(missed);
			if (row && this.#hasInput(row)) await this.#execute(row);
			if (this.#released) {
				this.#lastTicked = frame;
				return;
			}
		}
		this.#lastTicked = frame;
		const row = this.#row(frame);
		if (row) await this.#execute(row);
	}

	#row(frame: number): Row | undefined {
		const step = this.#steps.find(candidate => candidate.start <= frame && frame < candidate.start + candidate.rows.length);
		if (!step) return undefined;
		const row = step.rows[frame - step.start];
		const planned: [number, number] = [row[0], row[1]];
		const radius = this.#config.play.cursor_deadzone;
		if (!this.#held || radius === 0 || Math.hypot(planned[0] - this.#held[0], planned[1] - this.#held[1]) >= radius) this.#held = planned;
		return [this.#held[0], this.#held[1], row[2], row[3], row[4]];
	}

	#wanted(row: Row): { left: boolean; right: boolean; scroll: number } {
		const play = this.#config.play;
		return { left: row[2] > play.button_threshold, right: row[3] > play.button_threshold, scroll: Math.abs(row[4]) >= play.scroll_threshold ? row[4] : 0 };
	}

	#hasInput(row: Row): boolean {
		const wanted = this.#wanted(row);
		return this.#left || this.#right || wanted.left || wanted.right || wanted.scroll !== 0;
	}

	async #execute(row: Row): Promise<void> {
		const wanted = this.#wanted(row);
		const released = (this.#left && !wanted.left) || (this.#right && !wanted.right);
		const pressed = (!this.#left && wanted.left) || (!this.#right && wanted.right);
		this.#left = wanted.left;
		this.#right = wanted.right;
		this.#scroll += wanted.scroll * this.#config.play.scroll_gain;
		const ticks = Math.trunc(this.#scroll);
		this.#scroll -= ticks;
		if (Math.abs(wanted.scroll) > Math.abs(this.#unreportedScroll)) this.#unreportedScroll = wanted.scroll;
		// A release stays where the press was last commanded, upstream's EndRule.RELEASE.
		if (!released) this.#at = [this.#snap(row[0], VIEW.w), this.#snap(row[1], VIEW.h)];
		await this.#screen.pointer(this.#at[0], this.#at[1], this.#left, this.#right, ticks);
		const ms = Date.now() - this.#began;
		this.#result.moves += 1;
		this.#result.firstMoveMs ??= ms;
		if (pressed) this.#result.pressMs ??= ms;
		if (released) {
			this.#result.releaseMs = ms;
			this.#result.release = [this.#at[0], this.#at[1]];
			this.#released = true;
		}
	}

	/** A row's coordinate on the capture's pixel grid, as a fraction of it (upstream's norm_to_screen). */
	#snap(value: number, size: number): number {
		return Math.min(Math.round(Math.min(1, Math.max(0, value)) * size), size - 1) / size;
	}

	/** Buttons up and the step's session ended; a session_end Dexter does not answer drops the connection. */
	async #tearDown(began: boolean, failure: Error | undefined): Promise<void> {
		if (this.#left || this.#right) {
			this.#left = false;
			this.#right = false;
			await this.#screen.pointer(this.#at[0], this.#at[1], false, false, 0).catch(() => {});
		}
		if (!began || this.#link.closed) return;
		try {
			this.#link.session.send({ type: "session_end", session_id: this.#id });
			await this.#link.expect(["session_ended"], REPLY_MS);
		} catch (error) {
			if (!failure) throw error;
			await this.#link.session.close().catch(() => {});
		}
	}
}

/** The shown browser tab as a Dexter screen: scaled CDP stills of its top 16:9, CDP mouse events. */
export async function browserDexterScreen(tab: BrowserTab): Promise<DexterScreen> {
	const width = await layoutWidth(tab);
	const height = (width * VIEW.h) / VIEW.w;
	const clip = { x: 0, y: 0, width, height, scale: VIEW.w / width };
	let left = false;
	let right = false;
	const mouse = (params: Record<string, unknown>) => tab.send("Input.dispatchMouseEvent", params);
	return {
		watch() {
			let newest: Uint8Array | undefined;
			let on = true;
			void (async () => {
				while (on) {
					try {
						const { data } = (await tab.send("Page.captureScreenshot", { format: "jpeg", quality: JPEG_QUALITY, clip })) as { data: string };
						newest = Buffer.from(data, "base64");
					} catch {
						await sleep(50);
					}
				}
			})();
			return {
				newest: () => newest,
				stop: () => {
					on = false;
				},
			};
		},
		async pointer(fx, fy, wantLeft, wantRight, ticks) {
			const x = fx * width;
			const y = fy * height;
			const buttons = () => Number(left) | (Number(right) << 1);
			await mouse({ type: "mouseMoved", x, y, button: left ? "left" : right ? "right" : "none", buttons: buttons() });
			for (const [button, want] of [["left", wantLeft], ["right", wantRight]] as const) {
				if ((button === "left" ? left : right) === want) continue;
				if (button === "left") left = want;
				else right = want;
				await mouse({ type: want ? "mousePressed" : "mouseReleased", x, y, button, buttons: buttons(), clickCount: 1 });
			}
			if (ticks) await mouse({ type: "mouseWheel", x, y, deltaX: 0, deltaY: -ticks * 100 });
		},
		close() {},
	};
}

/** The page's own layout width: the share's screencast metadata (tab.viewport) can trail a navigation. */
async function layoutWidth(tab: BrowserTab): Promise<number> {
	const { cssLayoutViewport } = (await tab.send("Page.getLayoutMetrics", {})) as { cssLayoutViewport: { clientWidth: number } };
	return cssLayoutViewport.clientWidth;
}

/** The place a drag instruction drops on: its last quoted name, when it names an item and a place. */
export function dropTarget(instruction: string): string | undefined {
	if (!/^drag\b/i.test(instruction.trim())) return undefined;
	const names = [...instruction.matchAll(/"([^"]+)"/g)].map(match => match[1].trim());
	return names.length >= 2 ? names[names.length - 1] : undefined;
}

/** A drag's release on the browser page: on the drop target or not, and what it landed on. */
export interface PageDrop {
	on: boolean;
	under: string;
	/** The release, in CSS pixels. */
	x: number;
	y: number;
}

/**
 * In the page: whether (x, y) lies on an element named `target` (aria-label, title, alt or short
 * text, case-insensitive) smaller than a quarter of the viewport, or inside one. Null when the page
 * shows no such element (a canvas, an image), so it cannot tell.
 */
const DROP_SCRIPT = `(x, y, target) => {
	const want = target.toLowerCase();
	const quarter = (innerWidth * innerHeight) / 4;
	const text = el => (typeof el.innerText === "string" && el.innerText.length <= 60 ? el.innerText : "");
	const named = el => [el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("alt"), text(el)].join(" ").toLowerCase().includes(want);
	const small = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.width * r.height < quarter; };
	const isTarget = el => small(el) && named(el);
	if (![...document.querySelectorAll("body *")].some(isTarget)) return null;
	for (const hit of document.elementsFromPoint(x, y)) for (let el = hit; el && el !== document.body; el = el.parentElement) if (isTarget(el)) return { on: true, under: target };
	const top = document.elementFromPoint(x, y);
	return { on: false, under: top ? top.getAttribute("aria-label") || (small(top) && text(top).trim().slice(0, 40)) || top.tagName.toLowerCase() : "nothing" };
}`;

/** Checks a drag's release against the drop target the page shows; undefined when the page shows none. */
export async function dropOnPage(tab: BrowserTab, target: string, release: [number, number]): Promise<PageDrop | undefined> {
	const width = await layoutWidth(tab);
	const x = Math.round(release[0] * width);
	const y = Math.round((release[1] * width * VIEW.h) / VIEW.w);
	const { result } = (await tab.send("Runtime.evaluate", { expression: `(${DROP_SCRIPT})(${x}, ${y}, ${JSON.stringify(target)})`, returnByValue: true })) as {
		result: { value?: { on?: unknown; under?: unknown } | null };
	};
	const value = result.value;
	if (!value || typeof value.on !== "boolean") return undefined;
	return { on: value.on, under: String(value.under), x, y };
}

/** The call desktop at X display `display` as a Dexter screen: an ffmpeg x11grab MJPEG stream scaled to VIEW, XTest input. */
export async function desktopDexterScreen(display: string): Promise<DexterScreen> {
	const x11 = await X11Input.connect(display);
	let left = false;
	let right = false;
	let ffmpeg: ChildProcess | undefined;
	return {
		watch() {
			let newest: Uint8Array | undefined;
			let pending = Buffer.alloc(0);
			const args = ["-loglevel", "error", "-f", "x11grab", "-framerate", "30", "-video_size", `${x11.width}x${x11.height}`, "-i", display, "-vf", `scale=${VIEW.w}:${VIEW.h}`, "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "5", "-"];
			const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "ignore"] });
			ffmpeg = child;
			child.on("error", () => {});
			child.stdout?.on("data", (chunk: Buffer) => {
				pending = Buffer.concat([pending, chunk]);
				// Each JPEG ends at its EOI marker; entropy-coded data never holds 0xFFD9.
				for (let end = pending.indexOf(EOI); end >= 0; end = pending.indexOf(EOI)) {
					newest = pending.subarray(0, end + 2);
					pending = pending.subarray(end + 2);
				}
			});
			return {
				newest: () => newest,
				stop: () => child.kill("SIGKILL"),
			};
		},
		async pointer(fx, fy, wantLeft, wantRight, ticks) {
			x11.move(fx * x11.width, fy * x11.height);
			if (left !== wantLeft) x11.button(1, (left = wantLeft));
			if (right !== wantRight) x11.button(3, (right = wantRight));
			// Buttons 4 and 5 scroll up and down, one notch a click.
			for (let i = 0; i < Math.abs(ticks); i++) {
				x11.button(ticks > 0 ? 4 : 5, true);
				x11.button(ticks > 0 ? 4 : 5, false);
			}
		},
		close() {
			ffmpeg?.kill("SIGKILL");
			x11.close();
		},
	};
}

const EOI = Buffer.from([0xff, 0xd9]);

/**
 * A mid-grey baseline JPEG of `width` x `height` (multiples of 8), YCbCr at 1x1 sampling: each 8x8
 * block codes a zero DC difference and an end of block, one bit each, under one-code Huffman tables.
 * Dexter's warmup wants a still of the capture's size before any screen is shared.
 */
export function blankJpeg(width: number, height: number): Uint8Array {
	const segment = (marker: number, body: number[]): number[] => [0xff, marker, (body.length + 2) >> 8, (body.length + 2) & 0xff, ...body];
	const oneCode = [1, ...new Array(15).fill(0), 0];
	const components = [1, 2, 3];
	const bits = (width / 8) * (height / 8) * components.length * 2;
	return new Uint8Array([
		0xff, 0xd8,
		...segment(0xdb, [0, ...new Array(64).fill(1)]),
		...segment(0xc0, [8, height >> 8, height & 0xff, width >> 8, width & 0xff, components.length, ...components.flatMap(id => [id, 0x11, 0])]),
		...segment(0xc4, [0x00, ...oneCode, 0x10, ...oneCode]),
		...segment(0xda, [components.length, ...components.flatMap(id => [id, 0x00]), 0, 63, 0]),
		...new Array(Math.ceil(bits / 8)).fill(0),
		0xff, 0xd9,
	]);
}
