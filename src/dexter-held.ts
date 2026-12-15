/**
 * ⚡ fast mode's Dexter: one `dexter` hub session (dexter.ts) held for as long as fast mode is on, and
 * the player that runs the planner's `dexter(instruction)` steps on the shown screen.
 *
 * Fast mode on opens the session beside Sense and the planner; it is ready once Dexter's
 * `server_config` is in, and warms up on the shown screen at once. A thin `keepalive` goes up every
 * {@link KEEPALIVE_MS} while no gesture plays. A connection that ends without fast mode ending it
 * opens a new session at once (after a failed open, after a back-off), so the next step finds one
 * ready; a refused key stops it. Fast mode off or the call's end terminates it.
 *
 * A gesture plays as upstream's step client plays it (vla_client `Play` and `StepPlayer`, Dexter
 * 959f53a): the view is set to the shown screen and warmed up once per size, `session_begin` and the
 * instruction go up, then on every frame of Dexter's control clock a JPEG of the view goes up with
 * the pointer's state, asking for actions every `request_stride` frames. The rows that come back
 * play frame by frame as pointer input, through Dexter's button and scroll thresholds. The gesture
 * ends at its first button release, when its time runs out or the caller takes the screen; then
 * `session_end`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import type { BrowserTab } from "./act";
import { DexterSession, PROTOCOL_VERSION, type Rect, type Row, type ServerMessage } from "./dexter";
import type { X11Input } from "./x11-input";

/** A held session sends a keepalive this often while no gesture plays. */
export const KEEPALIVE_MS = 20_000;
/** Waits before each new open after consecutive failed ones (the last repeats). */
export const REOPEN_MS: readonly number[] = [0, 2_000, 5_000, 15_000, 30_000];
/** A step waits this long for a session still opening. */
export const READY_MS = 30_000;
/** A gesture's own time: Dexter plays human-speed motion, about 2 s for a drag. */
export const GESTURE_MS = 20_000;
const HANDSHAKE_MS = 10_000;
const REPLY_MS = 60_000;
const WARMUP_MS = 300_000;
/** No actions for this long ends a gesture. */
const ANSWER_MS = 10_000;
const JPEG_QUALITY = 50;
/** Two presses in one step's rows: the next request waits for the step's end. */
const DOUBLE_PRESS = 2;
/** One wheel tick on the browser, in CSS pixels. */
const WHEEL_TICK_PX = 100;
/** The desktop's frames come at Dexter's control clock (`control_hz`, 30 on the model served now). */
const DESKTOP_GRAB_FPS = 30;

type ServerConfig = Extract<ServerMessage, { type: "server_config" }>;
type Actions = Extract<ServerMessage, { type: "actions" }>;

export interface Point {
	x: number;
	y: number;
}

/** One pointer command in screen pixels: where it is, which buttons are held, wheel ticks (positive up). */
export interface PointerCommand extends Point {
	left: boolean;
	right: boolean;
	scroll: number;
}

/** The shown screen as a gesture drives it. */
export interface DexterScreen {
	/** The whole screen, in its own pixels. */
	readonly display: Rect;
	/** A JPEG of `rect` of the screen, exactly `rect.w` x `rect.h` pixels. */
	frame(rect: Rect): Promise<Uint8Array>;
	pointer(command: PointerCommand): Promise<void>;
	/** Frees what taking frames holds. */
	close(): void;
}

/** How a gesture went: its times from the instruction going up, and Dexter's answers. */
export interface GestureEnd {
	/** Waited for the held session to be ready. */
	readyMs: number;
	/** Instruction up to the release. */
	ms: number;
	firstMoveMs?: number;
	pressMs?: number;
	releaseMs?: number;
	moves: number;
	/** Frames sent up: below the clock's count when taking a frame is slower than a frame. */
	observed: number;
	/** Dexter's model time per answer. */
	inferenceMs: number[];
	/** Each request's frame up to its actions back. */
	roundTripMs: number[];
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function presses(rows: Row[], column: 2 | 3): number {
	let count = 0;
	for (let i = 0; i < rows.length; i++) if (rows[i][column] >= 0.5 && (i === 0 || rows[i - 1][column] < 0.5)) count += 1;
	return count;
}

/** Upstream's StepPlayer with its mouse policy and cursor dead zone, for the release end rule. */
export class Player {
	#config: ServerConfig;
	#rect: Rect;
	#steps: { start: number; source: Actions }[] = [];
	#lastRequest: number | undefined;
	#awaiting = false;
	#requestAfter = 0;
	#lastTicked = -1;
	#lastObserved = -1;
	#held: [number, number] | undefined;
	#left = false;
	#right = false;
	#scrollSum = 0;
	#unreportedScroll = 0;
	#commanded: Point | undefined;
	released = false;

	constructor(config: ServerConfig, rect: Rect) {
		this.#config = config;
		this.#rect = rect;
	}

	get buttonsHeld(): boolean {
		return this.#left || this.#right;
	}

	takeStep(source: Actions, frame: number): void {
		const start = Math.max(frame, ...this.#steps.map(step => step.start + step.source.rows.length));
		this.#steps = [...this.#steps.filter(step => step.start + step.source.rows.length > frame), { start, source }];
		this.#awaiting = false;
		const end = start + source.rows.length;
		const twice = presses(source.rows, 2) >= DOUBLE_PRESS || presses(source.rows, 3) >= DOUBLE_PRESS;
		this.#requestAfter = twice ? end : start + Math.max(1, source.rows.length - (source.first_frame_id - source.read_frame_id));
	}

	/** The pointer commands of `frame`, and of the frames since the last tick that hold or press anything. */
	tick(frame: number): PointerCommand[] {
		if (frame <= this.#lastTicked) throw new Error(`frame ${frame} is not after the last ticked frame ${this.#lastTicked}`);
		const commands: PointerCommand[] = [];
		for (let missed = this.#lastTicked + 1; missed < frame; missed++) {
			const row = this.#row(missed);
			if (row && this.#hasInput(row)) commands.push(this.#execute(row));
			if (this.released) {
				this.#lastTicked = frame;
				return commands;
			}
		}
		this.#lastTicked = frame;
		const row = this.#row(frame);
		if (row) commands.push(this.#execute(row));
		return commands;
	}

	/** The state `frame`'s capture goes up with, and whether it asks for actions. */
	observe(frame: number, at: Point): { state: Row; request: boolean } {
		if (frame <= this.#lastObserved) throw new Error(`frame ${frame} is not after the last observed frame ${this.#lastObserved}`);
		this.#lastObserved = frame;
		const request =
			this.#lastRequest === undefined ||
			(!this.#awaiting && frame >= this.#requestAfter && frame - this.#lastRequest >= this.#config.image_schedule.request_stride);
		if (request) {
			this.#lastRequest = frame;
			this.#awaiting = true;
		}
		const rect = this.#rect;
		const scroll = this.#unreportedScroll;
		this.#unreportedScroll = 0;
		return { state: [clamp01((at.x - rect.x) / rect.w), clamp01((at.y - rect.y) / rect.h), this.#left ? 1 : 0, this.#right ? 1 : 0, scroll], request };
	}

	/** The row `frame` plays, its point through the cursor dead zone. */
	#row(frame: number): Row | undefined {
		const step = this.#steps.find(s => s.start <= frame && frame < s.start + s.source.rows.length);
		if (!step) return undefined;
		const [x, y, left, right, scroll] = step.source.rows[frame - step.start];
		const zone = this.#config.play.cursor_deadzone;
		const held = this.#held;
		if (zone === 0 || !held || (x - held[0]) ** 2 + (y - held[1]) ** 2 >= zone * zone) this.#held = [x, y];
		const [heldX, heldY] = this.#held as [number, number];
		return [heldX, heldY, left, right, scroll];
	}

	#wanted(row: Row): { left: boolean; right: boolean; scroll: number } {
		const { button_threshold, scroll_threshold } = this.#config.play;
		return { left: row[2] > button_threshold, right: row[3] > button_threshold, scroll: Math.abs(row[4]) >= scroll_threshold ? row[4] : 0 };
	}

	#hasInput(row: Row): boolean {
		const wanted = this.#wanted(row);
		return this.#left || this.#right || wanted.left || wanted.right || wanted.scroll !== 0;
	}

	#execute(row: Row): PointerCommand {
		const wanted = this.#wanted(row);
		const released = (this.#left && !wanted.left) || (this.#right && !wanted.right);
		this.#left = wanted.left;
		this.#right = wanted.right;
		this.#scrollSum += wanted.scroll * this.#config.play.scroll_gain;
		const ticks = Math.trunc(this.#scrollSum);
		this.#scrollSum -= ticks;
		if (Math.abs(wanted.scroll) > Math.abs(this.#unreportedScroll)) this.#unreportedScroll = wanted.scroll;
		const rect = this.#rect;
		let point = { x: Math.min(Math.round(rect.x + clamp01(row[0]) * rect.w), rect.x + rect.w - 1), y: Math.min(Math.round(rect.y + clamp01(row[1]) * rect.h), rect.y + rect.h - 1) };
		if (released) {
			if (!this.#commanded) throw new Error("a release that ends the gesture needs a press posted before it");
			// A release lands where the press was last moved to, not where the release row points.
			point = this.#commanded;
			this.released = true;
		}
		this.#commanded = point;
		return { ...point, left: wanted.left, right: wanted.right, scroll: ticks };
	}
}

/** One thin connection after its handshake: Dexter's config, the view it has set, and replies awaited in order. */
class Link {
	readonly session: DexterSession;
	config!: ServerConfig;
	view: { display: Rect; capture: Rect } | undefined;
	#warmed = new Set<string>();
	#waiters: { types: readonly string[]; resolve: (message: ServerMessage) => void; reject: (error: Error) => void }[] = [];
	/** The playing gesture's session and where its actions go. */
	gesture: { sessionId: string; take: (actions: Actions) => void } | undefined;
	ended: Error | undefined;
	#log: (line: string) => void;

	constructor(session: DexterSession, log: (line: string) => void) {
		this.session = session;
		this.#log = log;
		session.onMessage(message => this.#route(message));
	}

	async handshake(): Promise<void> {
		this.session.send({ type: "config", protocol_version: PROTOCOL_VERSION, package_version: "urun-live", platform: "linux", features: [] });
		const config = (await this.expect(["server_config"], HANDSHAKE_MS)) as ServerConfig;
		if (config.allowed_features.length) throw new Error(`dexter granted ${config.allowed_features.join(", ")}, which was not asked for`);
		if (config.combine.name !== "play_steps") throw new Error(`dexter's combine rule is ${config.combine.name}; only step models play here`);
		if (!config.image_schedule.image_on_every_capture) throw new Error("dexter's model does not read an image of every capture");
		this.config = config;
	}

	/** Sets the view to `screen` and warms it up, unless it is already set; the capture rect. */
	async fit(screen: DexterScreen): Promise<Rect> {
		const display = screen.display;
		const view = this.view;
		if (view && view.display.x === display.x && view.display.y === display.y && view.display.w === display.w && view.display.h === display.h) return view.capture;
		this.view = undefined;
		this.session.send({ type: "view", display, wanted: display });
		const reply = await this.expect(["view_set", "view_refused"], REPLY_MS);
		if (reply.type === "view_refused") throw new Error(`dexter refused the view: ${reply.reason}`);
		if (reply.type !== "view_set") throw new Error(`expected view_set, got ${reply.type}`);
		const { capture } = reply;
		const size = `${capture.w}x${capture.h}`;
		if (!this.#warmed.has(size)) {
			this.session.send({ type: "warmup", frame: await screen.frame(capture) });
			await this.expect(["warmup_done"], WARMUP_MS);
			this.#warmed.add(size);
		}
		this.view = { display, capture };
		this.#log(`[dexter] view ${display.w}x${display.h}, capture ${capture.w}x${capture.h} at ${capture.x},${capture.y}`);
		return capture;
	}

	expect(types: readonly string[], timeoutMs: number): Promise<ServerMessage> {
		if (this.ended) return Promise.reject(this.ended);
		const { promise, resolve, reject } = Promise.withResolvers<ServerMessage>();
		const waiter = { types, resolve, reject };
		const timer = setTimeout(() => {
			this.#waiters = this.#waiters.filter(w => w !== waiter);
			reject(new Error(`no ${types[0]} from dexter within ${timeoutMs / 1000} s`));
		}, timeoutMs);
		waiter.resolve = message => (clearTimeout(timer), resolve(message));
		waiter.reject = error => (clearTimeout(timer), reject(error));
		this.#waiters.push(waiter);
		return promise;
	}

	end(error: Error): void {
		this.ended = error;
		for (const waiter of this.#waiters.splice(0)) waiter.reject(error);
	}

	#route(message: ServerMessage): void {
		switch (message.type) {
			case "actions":
				if (message.session_id === this.gesture?.sessionId) this.gesture.take(message);
				return;
			case "obs_ack":
			case "keepalive":
			case "session_ready":
			case "session_ended":
				return;
			default: {
				const waiter = this.#waiters.shift();
				if (!waiter) return;
				if (waiter.types.includes(message.type)) waiter.resolve(message);
				else waiter.reject(new Error(`expected ${waiter.types[0]} from dexter, got ${message.type}`));
			}
		}
	}
}

export interface HeldDexterOptions {
	apiKey: string;
	/** The hub that runs the `dexter` app; dexter.ts's DEXTER_HUB_URL when unset. */
	hubUrl?: string;
	/** The shown screen, to warm up on as soon as a session is ready; undefined when none is shared. */
	screen?(): Promise<DexterScreen | undefined>;
	log?(line: string): void;
	keepaliveMs?: number;
	reopenMs?: readonly number[];
}

/** The `dexter` hub session ⚡ fast mode holds for the call. */
export class HeldDexter {
	#o: HeldDexterOptions;
	#link: Link | undefined;
	#opening: Promise<Link> | undefined;
	#failures = 0;
	#refused: Error | undefined;
	#closed = false;
	#abort = new AbortController();
	#keepalive: ReturnType<typeof setInterval> | undefined;
	#reopen: ReturnType<typeof setTimeout> | undefined;

	constructor(o: HeldDexterOptions) {
		this.#o = o;
	}

	/** The hub session held now, once ready. */
	get sessionId(): string | undefined {
		return this.#link?.session.id;
	}

	/** Opens the session and keeps it: keepalives, and a new one when it ends. */
	start(): void {
		if (this.#keepalive || this.#closed) return;
		this.#keepalive = setInterval(() => this.#beat(), this.#o.keepaliveMs ?? KEEPALIVE_MS);
		this.#open();
	}

	/** Terminates the session and stops keeping one; an open under way terminates its session as it lands. */
	async close(): Promise<void> {
		this.#closed = true;
		clearInterval(this.#keepalive);
		clearTimeout(this.#reopen);
		this.#abort.abort();
		const link = this.#link;
		this.#link = undefined;
		const opening = this.#opening;
		await Promise.all([link?.session.close(), opening?.then(
			opened => opened.session.close(),
			() => {},
		)]);
	}

	/**
	 * Plays one gesture on `screen`: waits up to {@link READY_MS} for the session, then plays until the
	 * first button release. Rejects when it did not end with one, or `signal` stopped it.
	 */
	async play(screen: DexterScreen, instruction: string, signal: AbortSignal): Promise<GestureEnd> {
		const asked = performance.now();
		const link = await this.#ready(signal);
		if (link.gesture) throw new Error("another dexter gesture is playing");
		const readyMs = Math.round(performance.now() - asked);
		const capture = await link.fit(screen);
		const player = new Player(link.config, capture);
		const sessionId = crypto.randomUUID().replaceAll("-", "");
		const inbox: Actions[] = [];
		const asks = new Map<number, number>();
		const end: GestureEnd = { readyMs, ms: 0, moves: 0, observed: 0, inferenceMs: [], roundTripMs: [] };
		const hz = link.config.control_hz;
		// Every gesture starts from the view's centre, as the first does. Started where the last drop left it
		// (on the Trash, 1920x993 desk), Dexter hovered there for the whole 20 s in 3 of 3 prod tries.
		let at: Point = { x: Math.round(capture.x + capture.w / 2), y: Math.round(capture.y + capture.h / 2) };
		await screen.pointer({ ...at, left: false, right: false, scroll: 0 });
		link.gesture = { sessionId, take: actions => inbox.push(actions) };
		let last = -1;
		let lastAnswer = performance.now();
		const started = performance.now();
		const since = (): number => Math.round(performance.now() - started);
		try {
			link.session.send({ type: "session_begin", session_id: sessionId });
			link.session.send({ type: "instruction", session_id: sessionId, text: instruction, frame_id: 0 });
			for (;;) {
				if (signal.aborted) throw new Error("preempted by the user");
				if (link.ended) throw new Error(`the dexter connection dropped: ${link.ended.message}`);
				if (performance.now() - started >= GESTURE_MS) throw new Error(`dexter's gesture did not finish in ${GESTURE_MS / 1000} s`);
				const capturedAt = (performance.now() - started) / 1000;
				const frame = Math.floor(capturedAt * hz);
				if (frame > last) {
					for (const actions of inbox.splice(0)) {
						lastAnswer = performance.now();
						if (!actions.step_status) throw new Error("dexter's actions carry no step status");
						end.inferenceMs.push(Math.round(actions.inference_ms));
						const asked = asks.get(actions.read_frame_id);
						if (asked !== undefined) end.roundTripMs.push(Math.round(lastAnswer - asked));
						player.takeStep(actions, frame);
					}
					for (const command of player.tick(frame)) {
						if (signal.aborted) throw new Error("preempted by the user");
						if (command.left && end.pressMs === undefined) end.pressMs = since();
						await screen.pointer(command);
						at = command;
						end.moves += 1;
						end.firstMoveMs ??= since();
					}
					const sample = player.observe(frame, at);
					const jpeg = await screen.frame(capture);
					if (sample.request) asks.set(frame, performance.now());
					link.session.send({ type: "obs", session_id: sessionId, frame: jpeg, state: sample.state, frame_id: frame, t: capturedAt, request: sample.request });
					end.observed += 1;
					if (player.released) {
						end.releaseMs = end.ms = since();
						return end;
					}
					if (performance.now() - lastAnswer >= ANSWER_MS) throw new Error(`dexter gave no answer for ${ANSWER_MS / 1000} s`);
					last = frame;
				}
				await sleep(Math.max(0, started + ((last + 1) / hz) * 1000 - performance.now()));
			}
		} finally {
			link.gesture = undefined;
			if (player.buttonsHeld) await screen.pointer({ x: at.x, y: at.y, left: false, right: false, scroll: 0 }).catch(() => {});
			if (!link.ended) link.session.send({ type: "session_end", session_id: sessionId });
		}
	}

	/** The ready link: the held one, the open under way (started now if none is), within {@link READY_MS}. */
	async #ready(signal: AbortSignal): Promise<Link> {
		if (this.#closed) throw new Error("dexter is closed");
		if (this.#link) return this.#link;
		if (this.#refused) throw this.#refused;
		if (!this.#opening) {
			clearTimeout(this.#reopen);
			this.#open();
		}
		const opening = this.#opening;
		if (!opening) throw this.#refused ?? new Error("dexter is closed");
		const waited = AbortSignal.any([signal, AbortSignal.timeout(READY_MS)]);
		const { promise, reject } = Promise.withResolvers<never>();
		const onAbort = (): void => reject(new Error(signal.aborted ? "preempted by the user" : `dexter was not ready within ${READY_MS / 1000} s`));
		waited.addEventListener("abort", onAbort, { once: true });
		try {
			return await Promise.race([opening, promise]);
		} finally {
			waited.removeEventListener("abort", onAbort);
		}
	}

	#open(): void {
		if (this.#closed || this.#opening || this.#refused) return;
		const opening = this.#connect();
		this.#opening = opening;
		opening.then(
			link => {
				if (this.#opening === opening) this.#opening = undefined;
				if (this.#closed) return;
				this.#link = link;
				this.#failures = 0;
			},
			(error: unknown) => {
				if (this.#opening === opening) this.#opening = undefined;
				if (this.#closed) return;
				const failure = error instanceof Error ? error : new Error(String(error));
				if (/HTTP 40[13]\b|^closed 4401\b/.test(failure.message)) {
					this.#refused = new Error(`dexter refused the key: ${failure.message}`);
					this.#o.log?.(`[dexter] ${this.#refused.message}`);
					return;
				}
				const delays = this.#o.reopenMs ?? REOPEN_MS;
				const wait = delays[Math.min(++this.#failures, delays.length - 1)];
				this.#o.log?.(`[dexter] did not open (${failure.message}); again in ${wait / 1000} s`);
				this.#reopen = setTimeout(() => this.#open(), wait);
			},
		);
	}

	async #connect(): Promise<Link> {
		const started = performance.now();
		const session = await DexterSession.open({ apiKey: this.#o.apiKey, hubUrl: this.#o.hubUrl, signal: this.#abort.signal });
		const link = new Link(session, line => this.#o.log?.(line));
		session.onClose((code, reason) => this.#ended(link, code, reason));
		try {
			if (this.#closed) throw new Error("dexter closed while opening");
			await link.handshake();
			const screen = await this.#o.screen?.().catch(() => undefined);
			if (screen) {
				await link.fit(screen).catch((error: unknown) => this.#o.log?.(`[dexter] warmup failed: ${error instanceof Error ? error.message : String(error)}`));
				screen.close();
			}
			// Ended while warming up: #ended saw no held link to replace, so it counts as a failed open.
			if (link.ended) throw link.ended;
		} catch (error) {
			await session.close().catch(() => {});
			throw error;
		}
		this.#o.log?.(`[dexter] session ${session.id} ready in ${Math.round(performance.now() - started)} ms`);
		return link;
	}

	/** A connection ended: by close(), or on its own, when a new session opens at once (a refused key excepted). */
	#ended(link: Link, code: number, reason: string): void {
		link.end(new Error(`closed ${code}${reason ? ` ${reason}` : ""}`));
		if (this.#link !== link) return;
		this.#link = undefined;
		if (this.#closed) return;
		if (code === 4401) {
			this.#refused = new Error(`dexter refused the key: ${reason}`);
			this.#o.log?.(`[dexter] ${this.#refused.message}`);
			return;
		}
		this.#o.log?.(`[dexter] session ${link.session.id} ended (${code}${reason ? ` ${reason}` : ""}); opening a new one`);
		this.#open();
	}

	#beat(): void {
		const link = this.#link;
		if (!link || link.gesture) return;
		try {
			link.session.send({ type: "keepalive" });
		} catch {
			// The connection is down: its close opens a new session.
		}
	}
}

/** A tab's screenshots of one rect, taken back to back: the newest JPEG, or the first one still coming. */
interface Shots {
	rect: Rect;
	latest: Promise<Uint8Array>;
	stopped: boolean;
	failed?: Error;
}

/**
 * The shared browser's shown tab: CDP screenshots of the view, CDP mouse events. A screenshot takes longer
 * than a frame of Dexter's clock (57 ms p50 for 1884x993 on a 2-core sandbox, more while the share's
 * screencast runs), so one is always in flight and a frame takes the newest, as upstream's frame sources do.
 */
export function browserDexterScreen(tab: BrowserTab): DexterScreen {
	const held = { left: false, right: false };
	const mouse = (params: Record<string, unknown>): Promise<unknown> => tab.send("Input.dispatchMouseEvent", params);
	let shots: Shots | undefined;
	const stop = (): void => {
		if (shots) shots.stopped = true;
		shots = undefined;
	};
	const start = (rect: Rect): Shots => {
		const first = Promise.withResolvers<Uint8Array>();
		const started: Shots = { rect, latest: first.promise, stopped: false };
		void (async () => {
			const clip = { x: rect.x, y: rect.y, width: rect.w, height: rect.h, scale: 1 };
			while (!started.stopped) {
				try {
					const { data } = (await tab.send("Page.captureScreenshot", { format: "jpeg", quality: JPEG_QUALITY, clip })) as { data: string };
					const jpeg = Buffer.from(data, "base64");
					first.resolve(jpeg);
					started.latest = Promise.resolve(jpeg);
				} catch (error) {
					started.failed = error instanceof Error ? error : new Error(String(error));
					first.reject(started.failed);
					return;
				}
			}
		})();
		return started;
	};
	return {
		display: { x: 0, y: 0, w: Math.round(tab.viewport.width), h: Math.round(tab.viewport.height) },
		async frame(rect) {
			if (!shots || shots.failed || shots.rect.x !== rect.x || shots.rect.y !== rect.y || shots.rect.w !== rect.w || shots.rect.h !== rect.h) {
				stop();
				shots = start(rect);
			}
			return shots.latest;
		},
		async pointer(command) {
			const { x, y } = command;
			const bits = (left: boolean, right: boolean): number => (left ? 1 : 0) | (right ? 2 : 0);
			const button = held.left ? "left" : held.right ? "right" : "none";
			await mouse({ type: "mouseMoved", x, y, button, buttons: bits(held.left, held.right) });
			for (const name of ["left", "right"] as const) {
				if (command[name] === held[name]) continue;
				held[name] = command[name];
				await mouse({ type: command[name] ? "mousePressed" : "mouseReleased", x, y, button: name, buttons: bits(held.left, held.right), clickCount: 1 });
			}
			if (command.scroll) await mouse({ type: "mouseWheel", x, y, deltaX: 0, deltaY: -command.scroll * WHEEL_TICK_PX });
		},
		close: stop,
	};
}

/** A running x11grab of one rect: its newest JPEG, or the first one still coming. */
interface Grab {
	rect: Rect;
	child: ChildProcess;
	latest: Promise<Uint8Array>;
	failed?: Error;
}

/** The call desktop: an x11grab MJPEG stream of the view at Dexter's control clock, XTest pointer input (the path omp's computer helpers use). */
export function desktopDexterScreen(display: string, x11: X11Input): DexterScreen {
	const held = { left: false, right: false };
	let grab: Grab | undefined;
	const stop = (): void => {
		grab?.child.kill();
		grab = undefined;
	};
	const start = (rect: Rect): Grab => {
		const args = ["-loglevel", "error", "-f", "x11grab", "-framerate", String(DESKTOP_GRAB_FPS), "-video_size", `${rect.w}x${rect.h}`, "-i", `${display}+${rect.x},${rect.y}`];
		const child = spawn("ffmpeg", [...args, "-f", "image2pipe", "-c:v", "mjpeg", "-q:v", "5", "-"], { stdio: ["ignore", "pipe", "ignore"] });
		let first = Promise.withResolvers<Uint8Array>();
		const started: Grab = { rect, child, latest: first.promise };
		let buffer = Buffer.alloc(0);
		child.stdout?.on("data", (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			// Entropy-coded JPEG data stuffs every 0xFF, so 0xFFD9 only ever ends a frame.
			for (let end = buffer.indexOf(EOI); end >= 0; end = buffer.indexOf(EOI)) {
				const jpeg = buffer.subarray(0, end + 2);
				buffer = buffer.subarray(end + 2);
				first.resolve(jpeg);
				started.latest = Promise.resolve(jpeg);
			}
		});
		child.on("exit", code => {
			started.failed = new Error(`the desktop capture exited (${code})`);
			first.reject(started.failed);
			first = Promise.withResolvers<Uint8Array>();
		});
		child.on("error", error => first.reject(error));
		return started;
	};
	return {
		display: { x: 0, y: 0, w: x11.width, h: x11.height },
		async frame(rect) {
			if (!grab || grab.failed || grab.rect.x !== rect.x || grab.rect.y !== rect.y || grab.rect.w !== rect.w || grab.rect.h !== rect.h) {
				stop();
				grab = start(rect);
			}
			return grab.latest;
		},
		async pointer(command) {
			x11.move(command.x, command.y);
			// X buttons: 1 left, 3 right; 4 and 5 wheel up and down.
			for (const [name, button] of [["left", 1], ["right", 3]] as const) {
				if (command[name] === held[name]) continue;
				held[name] = command[name];
				x11.button(button, command[name]);
			}
			for (let i = 0; i < Math.abs(command.scroll); i++) {
				x11.button(command.scroll > 0 ? 4 : 5, true);
				x11.button(command.scroll > 0 ? 4 : 5, false);
			}
		},
		close: stop,
	};
}

const EOI = Buffer.from([0xff, 0xd9]);
