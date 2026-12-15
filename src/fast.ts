/**
 * ⚡ Fast mode: the pilot drives the shared screen itself, step by step, instead of handing each
 * request to the coding agent turn by turn (see docs/fast-mode.md).
 *
 * The pilot is uRun's voice agent in text mode on its own realtime session
 * (`/v1/realtime?model=<URUN_LIVE_PILOT_MODEL>`, `x_urun.pilot: true`). It hears the call's audio,
 * sees the shared screen as low-rate frames, and calls the client's tools:
 *   act({kind, x?, y?, path?, dx?, dy?, text?, keys?, target?: {css?, ax_ref?}}) -> {ok, error?, ms}
 *   overlay({id, shape, x?, y?, w?, h?, text?, style?})                         -> {ok}
 *   escalate({goal, context})                                                  -> {plan?, result?}
 * Before each tool's output the client sends the screen the step left, so the pilot's next round
 * sees it. Points are pixels of the frames it is sent (FRAME_WIDTH x FRAME_HEIGHT).
 */
import { isRecord } from "./protocol";

export const FRAME_WIDTH = 1280;
export const FRAME_HEIGHT = 720;
/** While the screen changes, one frame goes to the pilot at most this often. */
export const FRAME_MS = 1_000;
/** The pilot's realtime model; the hub's own name for the voice agent. */
export const DEFAULT_PILOT_MODEL = "voice-agent";

export type ActKind = "click" | "double_click" | "right_click" | "drag" | "scroll" | "move" | "type" | "key";
export const ACT_KINDS: readonly ActKind[] = ["click", "double_click", "right_click", "drag", "scroll", "move", "type", "key"];

export interface Act {
	kind: ActKind;
	x?: number;
	y?: number;
	path?: [number, number][];
	dx?: number;
	dy?: number;
	text?: string;
	keys?: string;
	target?: { css?: string; ax_ref?: string };
}

export interface ActResult {
	ok: boolean;
	error?: string;
	ms: number;
}

export type OverlayShape = "circle" | "arrow" | "box" | "text" | "clear";

export interface Overlay {
	id: string;
	shape: OverlayShape;
	x?: number;
	y?: number;
	w?: number;
	h?: number;
	text?: string;
	style?: string;
}

export interface Escalation {
	goal: string;
	context: string;
}

export interface EscalationResult {
	plan?: string[];
	result?: string;
}

const POINT = { type: "number", description: `Pixels of the screen image (${FRAME_WIDTH}x${FRAME_HEIGHT}), 0,0 top left.` };

/** The pilot's tools, as realtime function tools. */
export const FAST_TOOLS = [
	{
		type: "function",
		name: "act",
		description:
			"One input step on the shared screen. click/double_click/right_click/move at x,y or on target.css; " +
			"drag along path (or from x,y by dx,dy); scroll by dx,dy (pixels, down is positive) at x,y; " +
			'type text into the focused field; key presses keys, e.g. "Enter", "ctrl+a". ' +
			'To open a web address: key "ctrl+l", type the address, key "Enter".',
		parameters: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ACT_KINDS },
				x: POINT,
				y: POINT,
				path: { type: "array", items: { type: "array", items: { type: "number" } }, description: "Points [x, y] for a drag." },
				dx: { type: "number" },
				dy: { type: "number" },
				text: { type: "string" },
				keys: { type: "string" },
				target: {
					type: "object",
					description: "The element to act on instead of x,y.",
					properties: { css: { type: "string", description: "A CSS selector in the page." }, ax_ref: { type: "string" } },
				},
			},
			required: ["kind"],
		},
	},
	{
		type: "function",
		name: "overlay",
		description: "Draw on the caller's view of the screen to show them something; shape clear removes id.",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string" },
				shape: { type: "string", enum: ["circle", "arrow", "box", "text", "clear"] },
				x: POINT,
				y: POINT,
				w: { type: "number" },
				h: { type: "number" },
				text: { type: "string" },
				style: { type: "string" },
			},
			required: ["id", "shape"],
		},
	},
	{
		type: "function",
		name: "escalate",
		description: "Hand a task you cannot do with act (code, files, long research) to the coding agent; returns its result.",
		parameters: {
			type: "object",
			properties: { goal: { type: "string" }, context: { type: "string" } },
			required: ["goal", "context"],
		},
	},
] as const;

export const PILOT_INSTRUCTIONS =
	"You are the fast pilot of a shared web browser on a voice call. The user talks; you see the screen " +
	`(${FRAME_WIDTH}x${FRAME_HEIGHT} pixels) and do what they ask with the act tool, one step per call, ` +
	"right away. Click at the pixel centre of what you see; use target.css only for a selector you are sure " +
	"the page has. When the task is done, say what you did in one short sentence. Use escalate only for " +
	"work the screen cannot do. If the user is only chatting, answer in one short sentence and do nothing.";

/** The pilot's `session.update`. */
export function pilotSession(): Record<string, unknown> {
	return {
		type: "session.update",
		session: {
			type: "realtime",
			instructions: PILOT_INSTRUCTIONS,
			output_modalities: ["text"],
			tools: FAST_TOOLS,
			tool_choice: "auto",
			x_urun: { pilot: true },
		},
	};
}

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A pilot's act arguments, or the reason they are not one. */
export function parseAct(raw: unknown): Act | string {
	if (!isRecord(raw)) return "act arguments must be an object";
	const kind = raw.kind;
	if (typeof kind !== "string" || !ACT_KINDS.includes(kind as ActKind)) return `act kind must be one of ${ACT_KINDS.join(", ")}`;
	const act: Act = { kind: kind as ActKind };
	const x = num(raw.x);
	const y = num(raw.y);
	if (x !== undefined && y !== undefined) {
		act.x = x;
		act.y = y;
	}
	if (Array.isArray(raw.path)) {
		const path = raw.path.filter((p): p is [number, number] => Array.isArray(p) && num(p[0]) !== undefined && num(p[1]) !== undefined);
		if (path.length) act.path = path.map(([px, py]) => [px, py]);
	}
	if (num(raw.dx) !== undefined) act.dx = num(raw.dx);
	if (num(raw.dy) !== undefined) act.dy = num(raw.dy);
	if (typeof raw.text === "string") act.text = raw.text;
	if (typeof raw.keys === "string") act.keys = raw.keys;
	if (isRecord(raw.target)) {
		const css = typeof raw.target.css === "string" && raw.target.css.trim() ? raw.target.css.trim() : undefined;
		const axRef = typeof raw.target.ax_ref === "string" && raw.target.ax_ref.trim() ? raw.target.ax_ref.trim() : undefined;
		if (css || axRef) act.target = { ...(css ? { css } : {}), ...(axRef ? { ax_ref: axRef } : {}) };
	}
	if (act.kind === "type" && act.text === undefined) return "type needs text";
	if (act.kind === "key" && !act.keys) return "key needs keys";
	if (act.kind === "drag" && !act.path && (act.x === undefined || (act.dx === undefined && act.dy === undefined))) return "drag needs path, or x,y with dx,dy";
	const pointed = act.kind === "click" || act.kind === "double_click" || act.kind === "right_click" || act.kind === "move";
	if (pointed && act.x === undefined && !act.target) return `${act.kind} needs x,y or target`;
	return act;
}

/** A parsed overlay, or the reason it is not one. */
export function parseOverlay(raw: unknown): Overlay | string {
	if (!isRecord(raw)) return "overlay arguments must be an object";
	const shapes: readonly string[] = ["circle", "arrow", "box", "text", "clear"];
	if (typeof raw.id !== "string" || !raw.id) return "overlay needs id";
	if (typeof raw.shape !== "string" || !shapes.includes(raw.shape)) return `overlay shape must be one of ${shapes.join(", ")}`;
	const overlay: Overlay = { id: raw.id.slice(0, 64), shape: raw.shape as OverlayShape };
	for (const key of ["x", "y", "w", "h"] as const) {
		const value = num(raw[key]);
		if (value !== undefined) overlay[key] = value;
	}
	if (typeof raw.text === "string") overlay.text = raw.text.slice(0, 200);
	if (typeof raw.style === "string") overlay.style = raw.style.slice(0, 64);
	return overlay;
}

const MODIFIERS: Record<string, { bit: number; key: string; code: string; vk: number }> = {
	alt: { bit: 1, key: "Alt", code: "AltLeft", vk: 18 },
	ctrl: { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
	control: { bit: 2, key: "Control", code: "ControlLeft", vk: 17 },
	meta: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
	cmd: { bit: 4, key: "Meta", code: "MetaLeft", vk: 91 },
	shift: { bit: 8, key: "Shift", code: "ShiftLeft", vk: 16 },
};

const NAMED_KEYS: Record<string, { key: string; code: string; vk: number; text?: string }> = {
	enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	return: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
	tab: { key: "Tab", code: "Tab", vk: 9 },
	escape: { key: "Escape", code: "Escape", vk: 27 },
	esc: { key: "Escape", code: "Escape", vk: 27 },
	backspace: { key: "Backspace", code: "Backspace", vk: 8 },
	delete: { key: "Delete", code: "Delete", vk: 46 },
	space: { key: " ", code: "Space", vk: 32, text: " " },
	arrowup: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	up: { key: "ArrowUp", code: "ArrowUp", vk: 38 },
	arrowdown: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	down: { key: "ArrowDown", code: "ArrowDown", vk: 40 },
	arrowleft: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	left: { key: "ArrowLeft", code: "ArrowLeft", vk: 37 },
	arrowright: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	right: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
	pageup: { key: "PageUp", code: "PageUp", vk: 33 },
	pagedown: { key: "PageDown", code: "PageDown", vk: 34 },
	home: { key: "Home", code: "Home", vk: 36 },
	end: { key: "End", code: "End", vk: 35 },
};

export interface KeyChord {
	/** Modifier bits as CDP's (Alt 1, Ctrl 2, Meta 4, Shift 8). */
	mods: number;
	modifiers: { key: string; code: string; vk: number }[];
	key: string;
	code: string;
	vk: number;
	/** The character the chord types, when no shortcut modifier is down. */
	text?: string;
}

/** `"ctrl+shift+t"`, `"Enter"`, `"a"` → chords; several chords separate by spaces (`"ctrl+a Delete"`). */
export function parseKeys(keys: string): KeyChord[] | string {
	const chords: KeyChord[] = [];
	for (const spec of keys.trim().split(/\s+/)) {
		const parts = spec.split("+").filter(Boolean);
		const last = parts.pop();
		if (!last) return `no key in "${spec}"`;
		let mods = 0;
		const modifiers: KeyChord["modifiers"] = [];
		for (const part of parts) {
			const modifier = MODIFIERS[part.toLowerCase()];
			if (!modifier) return `unknown modifier "${part}"`;
			mods |= modifier.bit;
			modifiers.push(modifier);
		}
		const named = NAMED_KEYS[last.toLowerCase()];
		const fn = /^f([1-9]|1[0-2])$/i.exec(last);
		let chord: KeyChord;
		if (named) chord = { mods, modifiers, key: named.key, code: named.code, vk: named.vk, text: named.text };
		else if (fn) chord = { mods, modifiers, key: `F${fn[1]}`, code: `F${fn[1]}`, vk: 111 + Number(fn[1]) };
		else if ([...last].length === 1) {
			const upper = last.toUpperCase();
			const letter = /[A-Z]/.test(upper);
			const digit = /[0-9]/.test(last);
			const code = letter ? `Key${upper}` : digit ? `Digit${last}` : "";
			const key = mods & 8 && letter ? upper : last;
			chord = { mods, modifiers, key, code, vk: letter || digit ? upper.charCodeAt(0) : 0, text: key };
		} else return `unknown key "${last}"`;
		// A shortcut types nothing (Ctrl+A selects all); Shift alone still types.
		if (mods & 7) chord.text = undefined;
		chords.push(chord);
	}
	return chords;
}

/** The address the pilot typed into the emulated address bar, as a URL to open. */
export function addressUrl(typed: string): string {
	const text = typed.trim();
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) || /^about:/i.test(text)) return text;
	if (/^[^\s/]+\.[^\s/]+(\/.*)?$/.test(text) || /^localhost(:\d+)?(\/.*)?$/.test(text)) return `https://${text}`;
	return `https://duckduckgo.com/?q=${encodeURIComponent(text)}`;
}

/** One pilot step's timing, in ms: `screenToActionMs` is from the newest frame the pilot had seen
 *  (the screen change it acted on) to the step landing on the screen. */
export interface StepTiming {
	kind: string;
	decideMs: number;
	execMs: number;
	screenToActionMs: number;
	ok: boolean;
}

export function percentile(values: readonly number[], p: number): number {
	if (!values.length) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

export interface PilotHandlers {
	act(act: Act): Promise<ActResult>;
	overlay(overlay: Overlay): Promise<{ ok: boolean }>;
	escalate(escalation: Escalation): Promise<EscalationResult>;
	/** The shared screen now, JPEG base64 at FRAME_WIDTH x FRAME_HEIGHT; undefined when nothing is shared. */
	frame(): Promise<string | undefined>;
	/** The pilot's words at the end of one of its turns. */
	onReply(text: string): void;
	onStep(timing: StepTiming): void;
	onClose(reason: string): void;
}

type HeaderWebSocket = new (url: string, init: { headers: Record<string, string> }) => WebSocket;

const READY_TIMEOUT_MS = 90_000;

/** The pilot's realtime session: audio and frames in, tool calls and its closing words out. */
export class Pilot {
	#socket: WebSocket;
	#handlers: PilotHandlers;
	#closed = false;
	/** Calls run one at a time, in the order the pilot made them. */
	#calls: Promise<void> = Promise.resolve();
	#text = "";
	#lastFrame = "";
	#lastFrameAt = 0;
	#frameTimer: ReturnType<typeof setInterval> | undefined;
	#framing = false;
	/** Set by the user's own input on the screen: steps fail until they give it back. */
	#preempted = false;

	private constructor(socket: WebSocket, handlers: PilotHandlers) {
		this.#socket = socket;
		this.#handlers = handlers;
	}

	/** `origin` is the uRun base URL (https://…); resolves once the session took the pilot's settings. */
	static async connect(origin: string, apiKey: string, model: string, handlers: PilotHandlers): Promise<Pilot> {
		const url = new URL(`/v1/realtime?model=${encodeURIComponent(model)}`, origin);
		url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
		const Ctor = WebSocket as unknown as HeaderWebSocket;
		const socket = new Ctor(url.toString(), { headers: { Authorization: `Bearer ${apiKey}` } });
		const pilot = new Pilot(socket, handlers);
		const ready = Promise.withResolvers<void>();
		const timer = setTimeout(() => ready.reject(new Error(`the pilot session did not start within ${READY_TIMEOUT_MS / 1000}s`)), READY_TIMEOUT_MS);
		let isReady = false;
		socket.addEventListener("message", message => {
			const data = message.data;
			const raw = typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8");
			let event: Record<string, unknown>;
			try {
				const parsed: unknown = JSON.parse(raw);
				if (!isRecord(parsed)) return;
				event = parsed;
			} catch {
				return;
			}
			if (!isReady) {
				if (event.type === "session.created") socket.send(JSON.stringify(pilotSession()));
				else if (event.type === "session.updated") {
					isReady = true;
					clearTimeout(timer);
					ready.resolve();
				} else if (event.type === "error") {
					clearTimeout(timer);
					ready.reject(new Error(`pilot session: ${JSON.stringify(event.error ?? event)}`));
				}
				return;
			}
			pilot.#onEvent(event);
		});
		socket.addEventListener("close", event => {
			clearTimeout(timer);
			pilot.#closed = true;
			clearInterval(pilot.#frameTimer);
			if (!isReady) ready.reject(new Error(`pilot session closed before it started (${event.code} ${event.reason})`));
			else handlers.onClose(event.reason || String(event.code));
		});
		await ready.promise;
		pilot.#frameTimer = setInterval(() => void pilot.#sendFrame(false), FRAME_MS);
		void pilot.#sendFrame(true);
		return pilot;
	}

	get open(): boolean {
		return !this.#closed && this.#socket.readyState === WebSocket.OPEN;
	}

	/** Call audio for the pilot to hear: mono PCM16 at 24 kHz. */
	sendAudio(pcm: Uint8Array): void {
		this.#send({ type: "input_audio_buffer.append", audio: Buffer.from(pcm).toString("base64") });
	}

	/** The user's own mouse or keyboard took the screen: steps fail until `resume`, and the session is told. */
	preempt(): void {
		if (this.#preempted) return;
		this.#preempted = true;
		this.#send({ type: "user_preempt", at: Date.now() });
	}

	/** The user gave the screen back. */
	resume(): void {
		this.#preempted = false;
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		clearInterval(this.#frameTimer);
		this.#socket.close(1000, "client_close");
	}

	#send(frame: Record<string, unknown>): void {
		if (this.open) this.#socket.send(JSON.stringify(frame));
	}

	/** Sends the screen when it changed (`force`: always, the pilot waits on it after a step). */
	async #sendFrame(force: boolean): Promise<void> {
		if (this.#framing && !force) return;
		this.#framing = true;
		try {
			const jpeg = await this.#handlers.frame();
			if (!jpeg || (!force && jpeg === this.#lastFrame)) return;
			this.#lastFrame = jpeg;
			this.#lastFrameAt = Date.now();
			this.#send({
				type: "conversation.item.create",
				item: { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:image/jpeg;base64,${jpeg}` }] },
			});
		} catch {
			// The tab is navigating or closed; the next tick sends the frame.
		} finally {
			this.#framing = false;
		}
	}

	#onEvent(event: Record<string, unknown>): void {
		switch (event.type) {
			case "response.output_text.delta":
				if (typeof event.delta === "string") this.#text += event.delta;
				break;
			case "response.done": {
				const text = this.#text.trim();
				this.#text = "";
				if (text) this.#handlers.onReply(text);
				break;
			}
			case "response.function_call_arguments.done": {
				const callId = typeof event.call_id === "string" ? event.call_id : "";
				const name = typeof event.name === "string" ? event.name : "";
				const args = typeof event.arguments === "string" ? event.arguments : "{}";
				const arrivedAt = Date.now();
				const seenAt = this.#lastFrameAt;
				this.#calls = this.#calls.then(() => this.#runCall(callId, name, args, arrivedAt, seenAt));
				break;
			}
			default:
				break;
		}
	}

	async #runCall(callId: string, name: string, rawArgs: string, arrivedAt: number, seenAt: number): Promise<void> {
		let output: unknown;
		let args: unknown;
		try {
			args = JSON.parse(rawArgs);
		} catch {
			args = undefined;
		}
		if (name === "act") {
			const act = parseAct(args);
			const started = Date.now();
			let result: ActResult;
			if (typeof act === "string") result = { ok: false, error: act, ms: 0 };
			else if (this.#preempted) result = { ok: false, error: "the user took the screen", ms: 0 };
			else {
				try {
					result = await this.#handlers.act(act);
				} catch (error) {
					result = { ok: false, error: error instanceof Error ? error.message : String(error), ms: Date.now() - started };
				}
			}
			const landed = Date.now();
			const timing: StepTiming = {
				kind: typeof act === "string" ? "invalid" : act.kind,
				decideMs: arrivedAt - seenAt,
				execMs: landed - started,
				screenToActionMs: landed - seenAt,
				ok: result.ok,
			};
			this.#handlers.onStep(timing);
			output = result;
		} else if (name === "overlay") {
			const overlay = parseOverlay(args);
			output = typeof overlay === "string" ? { ok: false, error: overlay } : await this.#handlers.overlay(overlay).catch(() => ({ ok: false }));
		} else if (name === "escalate") {
			const goal = isRecord(args) && typeof args.goal === "string" ? args.goal : "";
			const context = isRecord(args) && typeof args.context === "string" ? args.context : "";
			output = goal ? await this.#handlers.escalate({ goal, context }).catch(error => ({ result: `escalation failed: ${error instanceof Error ? error.message : String(error)}` })) : { result: "escalate needs a goal" };
		} else output = { ok: false, error: `unknown tool ${name}` };
		// The screen the step left goes first: the pilot's next round looks at it.
		await this.#sendFrame(true);
		this.#send({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) } });
	}
}
