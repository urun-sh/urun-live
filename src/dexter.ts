/**
 * Dexter's thin protocol (v106) on a `dexter` session of the uRun hub: the wire upstream's Python
 * `vla_client` speaks through its relay (dexter_x11), here without a relay.
 *
 * `POST /v1/sessions {metadata: {app: "dexter", function: "serve"}}` queues the session; once
 * `GET /v1/sessions/<id>` reads `running` with an `sfu_attach` grant, two data streams carry the thin
 * protocol: msgpack messages up on `thin_up`, down on `thin_down`. Every stream frame is an envelope
 * `[0x01][kind][payload]` (subprotocol `urun-stream-v1`); a message whose envelope would pass 248 KiB goes
 * as `chunk` envelopes and one terminal envelope, which the other side rejoins. A JSON envelope
 * `{close, reason}` down is Dexter closing the connection with that WebSocket close code (4400 refused,
 * 4401 key refused, 4410 session over; 1008, 1011 and 1012 ask for a new connection). One hub session
 * serves one connection, so every end terminates it.
 *
 * The streams alone do not count as an attached client: the SFU's consumer count is the `role: "client"`
 * awareness states of the session's `$presence` doc, and the runtime parks a session that count leaves at 0
 * for two minutes after it starts. So the connection also holds `/doc/<id>/$presence` open (y-websocket)
 * with that awareness state, renewed well inside y-protocols' 30 s timeout.
 *
 * Messages carry upstream's own field names (Dexter 959f53a, `vla_protocol/messages.py`), and what Dexter
 * sends is checked as upstream checks it. Playing `actions` rows on a screen is the caller's.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { decode, encode } from "@msgpack/msgpack";

export const PROTOCOL_VERSION = 106;
/** The prod hub that runs the `dexter` app. */
export const DEXTER_HUB_URL = "https://hub.lax.prod.cloud.urun.sh";
const POLL_MS = 2_000;
const STREAM_PROTOCOL = "urun-stream-v1";
const ENVELOPE_VERSION = 0x01;
const KIND_BINARY = 0x00;
const KIND_JSON = 0x02;
const KIND_END = 0x03;
const KIND_CHUNK = 0x04;
const PRESENCE_DOC = "$presence";
/** y-websocket's awareness message, and how often the state is renewed (y-protocols drops it after 30 s). */
const MESSAGE_AWARENESS = 1;
const PRESENCE_RENEW_MS = 15_000;
/** The largest envelope, header included: the SFU's data channel drops any message past 256 KiB. */
export const MAX_ENVELOPE_BYTES = 253_952;
const ROW_WIDTH = 5;
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FEATURES: Record<string, true> = { play_settings: true, step_mode: true, debug_data: true };
const STEP_STATUSES: Record<string, true> = { none: true, complete: true, impossible: true };
const COMBINE_RULES: Record<string, true> = { play_to_end: true, replace: true, play_steps: true };
const ENDED_STATES: Record<string, true> = { failed: true, completed: true, paused: true };

export type Rect = { x: number; y: number; w: number; h: number };
/** One row of five numbers: a control step in `actions`, the observed state in `obs`. */
export type Row = [number, number, number, number, number];
export type Feature = "play_settings" | "step_mode" | "debug_data";
export type StepStatus = "none" | "complete" | "impossible";
export type ImageSchedule = {
	request_stride: number;
	images_per_request: number;
	image_stride: number;
	image_on_every_capture: boolean;
};
export type PlayNumbers = { button_threshold: number; cursor_deadzone: number; scroll_threshold: number; scroll_gain: number };
export type CombineRule = { name: "play_to_end" | "replace" | "play_steps"; numbers: Record<string, number> };

/** What the client sends. */
export type ClientMessage =
	| { type: "config"; protocol_version: number; package_version: string; platform: "linux" | "macos"; features: Feature[] }
	| { type: "view"; display: Rect; wanted: Rect }
	| { type: "warmup"; frame: Uint8Array }
	| { type: "session_begin" | "session_end"; session_id: string }
	| { type: "instruction"; session_id: string; text: string; frame_id: number }
	| { type: "obs"; session_id: string; frame: Uint8Array | null; state: Row; frame_id: number; t: number; request: boolean }
	| { type: "keepalive" };

/** What Dexter sends, checked. */
export type ServerMessage =
	| {
			type: "server_config";
			protocol_version: number;
			control_hz: number;
			image_schedule: ImageSchedule;
			play: PlayNumbers;
			combine: CombineRule;
			allowed_features: Feature[];
			model?: string;
	  }
	| { type: "view_set"; capture: Rect }
	| { type: "view_refused"; reason: string }
	| { type: "warmup_done" | "keepalive" }
	| { type: "session_ready" | "session_ended"; session_id: string }
	| { type: "obs_ack"; session_id: string; frame_id: number }
	| {
			type: "actions";
			session_id: string;
			rows: Row[];
			first_frame_id: number;
			read_frame_id: number;
			inference_ms: number;
			step_status?: StepStatus;
	  };

type Fields = Record<string, unknown>;

function isMap(raw: unknown): raw is Fields {
	return typeof raw === "object" && raw !== null && !Array.isArray(raw) && !(raw instanceof Uint8Array);
}

function field(raw: unknown, name: string): unknown {
	if (!isMap(raw) || !(name in raw)) throw new Error(`missing field ${name}`);
	return raw[name];
}

function str(raw: unknown, name: string): string {
	const value = field(raw, name);
	if (typeof value !== "string") throw new Error(`field ${name} must be a string, got ${String(value)}`);
	return value;
}

function int(raw: unknown, name: string, least = Number.MIN_SAFE_INTEGER): number {
	const value = field(raw, name);
	if (typeof value !== "number" || !Number.isInteger(value)) throw new Error(`field ${name} must be an integer, got ${String(value)}`);
	if (value < least) throw new Error(`field ${name} must be at least ${least}, got ${value}`);
	return value;
}

function num(raw: unknown, name: string): number {
	const value = field(raw, name);
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`field ${name} must be a finite number, got ${String(value)}`);
	return value;
}

function sessionId(raw: unknown): string {
	const id = str(raw, "session_id");
	if (!SESSION_ID.test(id)) throw new Error(`bad session id ${id}`);
	return id;
}

function rect(raw: unknown, name: string): Rect {
	const value = field(raw, name);
	return { x: int(value, "x"), y: int(value, "y"), w: int(value, "w", 1), h: int(value, "h", 1) };
}

/** Decodes and checks one message from Dexter; throws on anything upstream's decoder refuses. */
export function decodeMessage(data: Uint8Array): ServerMessage {
	const raw = decode(data);
	if (!isMap(raw)) throw new Error("a thin message must be a map");
	switch (raw.type) {
		case "server_config": {
			if (raw.protocol_version !== PROTOCOL_VERSION) throw new Error(`protocol version ${String(raw.protocol_version)} is not ${PROTOCOL_VERSION}`);
			const schedule = field(raw, "image_schedule");
			const image_on_every_capture = field(schedule, "image_on_every_capture");
			if (typeof image_on_every_capture !== "boolean") throw new Error("field image_on_every_capture must be a bool");
			const play = field(raw, "play");
			const combine = field(raw, "combine");
			const name = str(combine, "name");
			if (!COMBINE_RULES[name]) throw new Error(`unknown combine rule ${name}`);
			const given = field(combine, "numbers");
			if (!isMap(given)) throw new Error("field numbers must be a map");
			const numbers: Record<string, number> = {};
			for (const key of Object.keys(given)) numbers[key] = num(given, key);
			const allowed = field(raw, "allowed_features");
			if (!Array.isArray(allowed) || allowed.some(f => typeof f !== "string" || !FEATURES[f])) throw new Error(`bad allowed_features ${String(allowed)}`);
			if (new Set(allowed).size !== allowed.length) throw new Error("allowed_features names a feature twice");
			const message: ServerMessage = {
				type: "server_config",
				protocol_version: PROTOCOL_VERSION,
				control_hz: int(raw, "control_hz", 1),
				image_schedule: {
					request_stride: int(schedule, "request_stride", 1),
					images_per_request: int(schedule, "images_per_request", 1),
					image_stride: int(schedule, "image_stride", 1),
					image_on_every_capture,
				},
				play: {
					button_threshold: num(play, "button_threshold"),
					cursor_deadzone: num(play, "cursor_deadzone"),
					scroll_threshold: num(play, "scroll_threshold"),
					scroll_gain: num(play, "scroll_gain"),
				},
				combine: { name: name as CombineRule["name"], numbers },
				allowed_features: allowed as Feature[],
			};
			if (raw.model != null) message.model = str(raw, "model");
			return message;
		}
		case "view_set":
			return { type: "view_set", capture: rect(raw, "capture") };
		case "view_refused":
			return { type: "view_refused", reason: str(raw, "reason") };
		case "warmup_done":
		case "keepalive":
			return { type: raw.type };
		case "session_ready":
		case "session_ended":
			return { type: raw.type, session_id: sessionId(raw) };
		case "obs_ack":
			return { type: "obs_ack", session_id: sessionId(raw), frame_id: int(raw, "frame_id") };
		case "actions": {
			const rows = field(raw, "rows");
			if (!Array.isArray(rows) || !rows.length) throw new Error("actions carry no rows");
			const message: ServerMessage = {
				type: "actions",
				session_id: sessionId(raw),
				rows: rows.map(r => {
					if (!Array.isArray(r) || r.length !== ROW_WIDTH) throw new Error(`a row must have ${ROW_WIDTH} values`);
					if (r.some(v => typeof v !== "number" || !Number.isFinite(v))) throw new Error(`a row value is not a finite number: ${String(r)}`);
					return [r[0], r[1], r[2], r[3], r[4]];
				}),
				first_frame_id: int(raw, "first_frame_id"),
				read_frame_id: int(raw, "read_frame_id"),
				inference_ms: num(raw, "inference_ms"),
			};
			if (message.first_frame_id <= message.read_frame_id)
				throw new Error(`first_frame_id ${message.first_frame_id} is not after read_frame_id ${message.read_frame_id}`);
			if ("step_status" in raw) {
				const status = str(raw, "step_status");
				if (!STEP_STATUSES[status]) throw new Error(`unknown step_status ${status}`);
				message.step_status = status as StepStatus;
			}
			return message;
		}
		default:
			throw new Error(`unknown thin message type ${String(raw.type)}`);
	}
}

/** One message as the envelopes that carry it up: `chunk`s of the largest size, then one `binary`. */
export function envelopes(payload: Uint8Array): Uint8Array[] {
	const room = MAX_ENVELOPE_BYTES - 2;
	const frames: Uint8Array[] = [];
	for (let offset = 0; ; offset += room) {
		const last = payload.length - offset <= room;
		const part = payload.subarray(offset, last ? payload.length : offset + room);
		const frame = new Uint8Array(part.length + 2);
		frame[0] = ENVELOPE_VERSION;
		frame[1] = last ? KIND_BINARY : KIND_CHUNK;
		frame.set(part, 2);
		frames.push(frame);
		if (last) return frames;
	}
}

export interface DexterOptions {
	apiKey: string;
	/** The hub that runs the `dexter` app; {@link DEXTER_HUB_URL} when unset. */
	hubUrl?: string;
	/** Stops the wait for a queued session; the session is terminated. */
	signal?: AbortSignal;
}

/** y-protocols' unsigned varint. */
function varUint(out: number[], n: number): void {
	while (n > 0x7f) {
		out.push(0x80 | (n & 0x7f));
		n = Math.floor(n / 128);
	}
	out.push(n);
}

/** A y-websocket awareness message carrying one client's state at `clock`; a null state removes it. */
export function awarenessMessage(clientId: number, clock: number, state: Record<string, unknown> | null): Uint8Array {
	const json = new TextEncoder().encode(JSON.stringify(state));
	const update: number[] = [];
	varUint(update, 1);
	varUint(update, clientId);
	varUint(update, clock);
	varUint(update, json.length);
	update.push(...json);
	const out: number[] = [];
	varUint(out, MESSAGE_AWARENESS);
	varUint(out, update.length);
	out.push(...update);
	return new Uint8Array(out);
}

/** One `dexter` hub session and its thin-protocol connection. */
export class DexterSession {
	readonly id: string;
	#up: WebSocket;
	#down: WebSocket;
	#presence: WebSocket;
	#presenceTimer: ReturnType<typeof setInterval>;
	#terminate: () => Promise<void>;
	#chunks: Uint8Array[] = [];
	#ended: Promise<void> | undefined;
	#onMessage: (message: ServerMessage) => void = () => {};
	#onClose: (code: number, reason: string) => void = () => {};

	private constructor(id: string, up: WebSocket, down: WebSocket, presence: WebSocket, terminate: () => Promise<void>) {
		this.id = id;
		this.#up = up;
		this.#down = down;
		this.#presence = presence;
		this.#terminate = terminate;
		down.onmessage = event => this.#receive(event.data);
		for (const socket of [up, down, presence]) socket.onclose = event => void this.#end(event.code, event.reason || "the stream closed");
		const clientId = Math.floor(Math.random() * 0xffffffff);
		let clock = 0;
		presence.send(awarenessMessage(clientId, clock, { role: "client" }));
		this.#presenceTimer = setInterval(() => presence.send(awarenessMessage(clientId, ++clock, { role: "client" })), PRESENCE_RENEW_MS);
	}

	/** Creates the hub session, waits until it runs and opens both streams. */
	static async open(options: DexterOptions): Promise<DexterSession> {
		const hub = (options.hubUrl ?? DEXTER_HUB_URL).replace(/\/+$/, "");
		const call = async (method: string, path: string, body?: unknown): Promise<Fields> => {
			const response = await fetch(`${hub}${path}`, {
				method,
				headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
			if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${await response.text()}`);
			const answer: unknown = await response.json();
			if (!isMap(answer)) throw new Error(`${method} ${path}: not a JSON object`);
			return answer;
		};
		const created = await call("POST", "/v1/sessions", { idempotency_key: crypto.randomUUID(), metadata: { app: "dexter", function: "serve" } });
		const id = str(created, "session_id");
		const terminate = async (): Promise<void> => {
			await call("POST", `/v1/sessions/${id}:terminate`);
		};
		const sockets: WebSocket[] = [];
		try {
			let view = await call("GET", `/v1/sessions/${id}`);
			while (view.state !== "running" || !view.sfu_attach) {
				if (ENDED_STATES[String(view.state)]) throw new Error(`dexter session ${id} ${String(view.state)}: ${String(view.terminal_reason ?? view.last_error)}`);
				await sleep(POLL_MS, undefined, { signal: options.signal });
				view = await call("GET", `/v1/sessions/${id}`);
			}
			const attach = view.sfu_attach;
			const dial = (path: string, protocol?: string): Promise<WebSocket> => {
				const url = new URL(str(attach, "url").replace(/^http/, "ws"));
				url.pathname = path;
				url.searchParams.set("gen", String(field(attach, "gen")));
				url.searchParams.set("token", str(attach, "token"));
				url.searchParams.set("peer", "client");
				const socket = new WebSocket(url, protocol);
				socket.binaryType = "arraybuffer";
				sockets.push(socket);
				return new Promise<WebSocket>((resolve, reject) => {
					socket.onopen = () => resolve(socket);
					socket.onerror = () => reject(new Error(`dexter ${path} did not open`));
					socket.onclose = event => reject(new Error(`dexter ${path} closed: ${event.code} ${event.reason}`));
				});
			};
			for (const name of ["thin_up", "thin_down"]) await dial(`/stream/${encodeURIComponent(id)}/${name}`, STREAM_PROTOCOL);
			await dial(`/doc/${encodeURIComponent(id)}/${PRESENCE_DOC}`);
		} catch (error) {
			for (const socket of sockets) socket.close();
			await terminate().catch(() => {});
			throw error;
		}
		return new DexterSession(id, sockets[0], sockets[1], sockets[2], terminate);
	}

	onMessage(listener: (message: ServerMessage) => void): void {
		this.#onMessage = listener;
	}

	/** The connection ended: Dexter's close code, the stream's, or 1000 from {@link close}. */
	onClose(listener: (code: number, reason: string) => void): void {
		this.#onClose = listener;
	}

	send(message: ClientMessage): void {
		if (this.#ended) throw new Error("the dexter connection is closed");
		if ("session_id" in message && !SESSION_ID.test(message.session_id)) throw new Error(`bad session id ${message.session_id}`);
		for (const frame of envelopes(encode(message))) this.#up.send(frame);
	}

	/** Closes both streams and terminates the hub session. */
	close(): Promise<void> {
		return this.#end(1000, "closed by the client");
	}

	#receive(data: unknown): void {
		if (!(data instanceof ArrayBuffer) || data.byteLength < 2 || new Uint8Array(data)[0] !== ENVELOPE_VERSION) {
			void this.#end(1002, "not a stream envelope");
			return;
		}
		const kind = new Uint8Array(data)[1];
		const payload = new Uint8Array(data, 2);
		if (kind === KIND_CHUNK) {
			this.#chunks.push(payload);
			return;
		}
		if (kind === KIND_END) {
			void this.#end(1000, "the stream ended");
			return;
		}
		const whole = new Uint8Array(this.#chunks.reduce((n, c) => n + c.length, payload.length));
		let offset = 0;
		for (const part of [...this.#chunks, payload]) {
			whole.set(part, offset);
			offset += part.length;
		}
		this.#chunks = [];
		let message: ServerMessage;
		try {
			if (kind === KIND_JSON) {
				const closing: unknown = JSON.parse(new TextDecoder().decode(whole));
				void this.#end(int(closing, "close"), isMap(closing) && typeof closing.reason === "string" ? closing.reason : "");
				return;
			}
			if (kind !== KIND_BINARY) throw new Error(`unknown stream kind ${kind}`);
			message = decodeMessage(whole);
		} catch (error) {
			void this.#end(1002, error instanceof Error ? error.message : String(error));
			return;
		}
		this.#onMessage(message);
	}

	/** Ends once: both streams close, the listener hears why, and the hub session is terminated (a failed terminate rejects {@link close}). */
	#end(code: number, reason: string): Promise<void> {
		if (this.#ended) return this.#ended;
		clearInterval(this.#presenceTimer);
		for (const socket of [this.#up, this.#down, this.#presence]) {
			socket.onclose = null;
			socket.close();
		}
		this.#onClose(code, reason);
		this.#ended = this.#terminate();
		this.#ended.catch(() => {}); // a stream-side end has no caller to reject; close() still returns the rejection
		return this.#ended;
	}
}
