/**
 * uRun realtime wire protocol (`GET /v1/live/sessions`, the public OpenAI GPT-Live dialect).
 */

/** Default model: the server serves the default voice agent only; a model suffix is refused (`model_not_available`). */
export const DEFAULT_MODEL = "voice-agent";
/** The only audio format the server speaks: mono PCM16 at 24 kHz. */
export const SAMPLE_RATE = 24_000;
/** Per-append cap the voice agent enforces on `session.*.append` content. */
export const MAX_APPEND_CHARS = 2_000;
export const LIVE_SESSIONS_PATH = "/v1/live/sessions";

export type ContextChannel = "commentary" | "thinking" | "instructions";

/** A token for one SFU room (`session.media`'s `sfu`): what the screen publisher joins with. */
export interface RoomGrant {
	url: string;
	token: string;
	gen: number;
	room: string;
}

export type ServerEvent =
	| { type: "session.queued"; position: number | null; depth: number | null; waitedMs: number }
	| { type: "session.started"; sessionId: string }
	| { type: "session.input_transcript.delta"; delta: string; startMs: number; endMs: number }
	| { type: "session.output_transcript.delta"; delta: string; startMs: number; endMs: number }
	| { type: "session.output_audio.delta"; audio: string }
	/** Carries NO utterance: the request is whatever the user just said (see {@link TranscriptTracker}). */
	| { type: "session.delegation.created"; id: string; target: string; offsetMs: number }
	/**
	 * The session's SFU room, right after `session.started` and again before a short-lived token
	 * expires. `grant.token` is the dialer's own: it may publish into the room.
	 */
	| { type: "session.media"; grant: RoomGrant }
	/** A function the session calls on this client (⚡ fast mode: `act`, `overlay`), answered with {@link functionCallOutput}. */
	| { type: "session.function_call"; callId: string; name: string; arguments: Record<string, unknown> }
	| { type: "session.usage.updated"; seconds: number }
	| { type: "session.closed"; reason: string }
	| { type: "error"; code: string; message: string; errorType: string }
	| { type: "other"; wireType: string };

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function str(value: unknown): string {
	return typeof value === "string" ? value : "";
}

/** Parses one server frame; `undefined` when it is not a JSON object with a string `type`. */
export function parseServerEvent(raw: string): ServerEvent | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || typeof parsed.type !== "string") return undefined;
	switch (parsed.type) {
		case "session.queued":
			return {
				type: "session.queued",
				position: typeof parsed.position === "number" ? parsed.position : null,
				depth: typeof parsed.depth === "number" ? parsed.depth : null,
				waitedMs: num(parsed.waited_ms),
			};
		case "session.started":
			return { type: "session.started", sessionId: isRecord(parsed.session) ? str(parsed.session.id) : "" };
		case "session.input_transcript.delta":
		case "session.output_transcript.delta":
			return {
				type: parsed.type,
				delta: str(parsed.delta),
				startMs: num(parsed.start_ms),
				endMs: num(parsed.end_ms),
			};
		case "session.output_audio.delta":
			return { type: "session.output_audio.delta", audio: str(parsed.delta) };
		case "session.delegation.created": {
			const delegation = isRecord(parsed.delegation) ? parsed.delegation : {};
			const id = str(delegation.id);
			if (!id) return undefined;
			return {
				type: "session.delegation.created",
				id,
				target: str(delegation.target),
				offsetMs: num(parsed.offset_ms),
			};
		}
		case "session.media": {
			const sfu = isRecord(parsed.sfu) ? parsed.sfu : {};
			const { url, token, gen, room } = sfu;
			if (typeof url !== "string" || !url || typeof token !== "string" || !token || typeof room !== "string" || !room) return undefined;
			if (typeof gen !== "number" || !Number.isInteger(gen) || gen < 0) return undefined;
			return { type: "session.media", grant: { url, token, gen, room } };
		}
		case "response.function_call_arguments.done": {
			const callId = str(parsed.call_id);
			const name = str(parsed.name);
			if (!callId || !name) return undefined;
			let args: unknown;
			try {
				args = JSON.parse(str(parsed.arguments) || "{}");
			} catch {
				args = undefined;
			}
			return { type: "session.function_call", callId, name, arguments: isRecord(args) ? args : {} };
		}
		case "session.usage.updated":
			return { type: "session.usage.updated", seconds: isRecord(parsed.usage) ? num(parsed.usage.seconds) : 0 };
		case "session.closed":
			return { type: "session.closed", reason: str(parsed.reason) };
		case "error": {
			const error = isRecord(parsed.error) ? parsed.error : {};
			return {
				type: "error",
				code: str(error.code),
				message: str(error.message) || "unknown error",
				errorType: str(error.type),
			};
		}
		default:
			return { type: "other", wireType: parsed.type };
	}
}

/** One conversation message item: a `session.start` `input` seed line. */
export interface MessageItem {
	type: "message";
	role: "user" | "assistant";
	content: { type: "input_text" | "output_text"; text: string }[];
}

export interface SessionConfig {
	model: string;
	instructions: string;
	/** `audio.output.voice`; fixed for the session's life (`session.update` refuses it). */
	voice?: string;
	/** History the session starts with: the call so far when a voice pick restarts the session. */
	input?: readonly MessageItem[];
	/** ⚡ fast mode on from the start (`session.fast`); off sends nothing, as before fast mode existed. */
	fast?: boolean;
	/** `pass_through`: the session answers each turn its own ASR ends, with no turn model in between (⚡ fast mode's planner). */
	turnDetection?: "pass_through";
}

/**
 * ⚡ fast mode switched in place on an s2s-fastmode session: on, the planner's prompt, `fast` and
 * `pass_through`; off, the voice agent's prompt and the engine's own turn detector (`smart_turn`), as a
 * session started without `turn_detection` runs. The prompt rides in `fast.instructions`: the GPT-Live
 * adapter refuses a session's own `instructions` after start (`immutable_field_update`).
 */
export function fastUpdate(on: boolean, instructions: string): string {
	return JSON.stringify({
		type: "session.update",
		session: { fast: { on, instructions }, turn_detection: { type: on ? "pass_through" : "smart_turn" } },
	});
}

export function transcriptItem(role: MessageItem["role"], text: string): MessageItem {
	return { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] };
}

/** The mandatory first client frame: model + config ride `session.start`, never the URL. */
export function sessionStart(config: SessionConfig): string {
	const output = config.voice ? { voice: config.voice } : undefined;
	return JSON.stringify({
		type: "session.start",
		event_id: "event_start",
		session: {
			model: config.model,
			instructions: config.instructions,
			audio: { format: { type: "audio/pcm", rate: SAMPLE_RATE }, ...(output ? { output } : {}) },
			delegation: { type: "client" },
			...(config.input?.length ? { input: config.input } : {}),
			...(config.fast ? { fast: { on: true } } : {}),
			...(config.turnDetection ? { turn_detection: { type: config.turnDetection } } : {}),
		},
	});
}

export function inputAudioAppend(pcm: Uint8Array): string {
	return JSON.stringify({ type: "session.input_audio.append", audio: Buffer.from(pcm).toString("base64") });
}

/** The answer to a `session.function_call`: `output` as the call's JSON result. */
export function functionCallOutput(callId: string, output: object): string {
	return JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output: JSON.stringify(output) } });
}

/** The user's own mouse or keyboard took the screen at `at` (epoch ms): the session's action stopped. */
export function userPreempt(at: number): string {
	return JSON.stringify({ type: "session.user_preempt", at });
}

/** Typed text from the user, injected as a conversation item (no microphone needed). */
export function userTextItem(text: string): string {
	return JSON.stringify({
		type: "conversation.item.create",
		item: { type: "message", role: "user", content: [{ type: "input_text", text }] },
	});
}

/**
 * A still from the caller's camera as a user image item (GPT-Live's `input_image`, a data URL). The
 * public surface has no video input, so the call sends periodic stills; the voice agent puts the
 * latest one on its next turn (an older voice agent takes the item and ignores it).
 */
export function userImageItem(mime: string, base64: string): string {
	return JSON.stringify({
		type: "conversation.item.create",
		item: { type: "message", role: "user", content: [{ type: "input_image", image_url: `data:${mime};base64,${base64}` }] },
	});
}

export function sessionClose(): string {
	return JSON.stringify({ type: "session.close" });
}

export function inputMute(muted: boolean): string {
	return JSON.stringify({ type: muted ? "session.input_audio.mute" : "session.input_audio.unmute" });
}

/** Splits `text` into pieces the voice agent accepts per append, preferring whitespace boundaries. */
export function chunkText(text: string, limit: number = MAX_APPEND_CHARS): string[] {
	const chunks: string[] = [];
	let rest = text.trim();
	while (rest.length > limit) {
		let cut = rest.lastIndexOf("\n", limit);
		if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
		if (cut < limit / 2) cut = limit;
		chunks.push(rest.slice(0, cut).trim());
		rest = rest.slice(cut).trim();
	}
	if (rest) chunks.push(rest);
	return chunks;
}

/**
 * Context appended for a delegation. `delegation_id` MUST be a delegation the session announced
 * (`unknown_delegation_id` otherwise). `commentary` is spoken, `thinking` is quiet context.
 */
export function contextAppend(channel: ContextChannel, content: string, delegationId: string | null): string {
	return JSON.stringify({
		type: `session.${channel}.append`,
		content,
		delegation_id: delegationId,
	});
}

/**
 * Rebuilds a delegation's request from the transcript. uRun's `session.delegation.created` never
 * carries the utterance (gpt_live.py `_on_delegation_request`: "the loop already has it"), so the
 * request is the user speech received since the previous delegation was taken.
 */
export class TranscriptTracker {
	#pending = "";
	#history = "";
	readonly #fallbackChars: number;

	constructor(fallbackChars = 600) {
		this.#fallbackChars = fallbackChars;
	}

	addInput(delta: string): void {
		this.#pending += delta;
		this.#history += delta;
		if (this.#history.length > 8_000) this.#history = this.#history.slice(-4_000);
	}

	/** The request for a new delegation; falls back to the recent speech when nothing is pending. */
	take(): string {
		const pending = collapse(this.#pending);
		this.#pending = "";
		if (pending) return pending;
		return collapse(this.#history.slice(-this.#fallbackChars));
	}
}

function collapse(text: string): string {
	return text.replaceAll(/\s+/g, " ").trim();
}
