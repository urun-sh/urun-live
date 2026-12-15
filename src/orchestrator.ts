/**
 * ⚡ The Sense-first orchestrator (item 4227): ONE client-side process holding three long-lived
 * realtime sessions over the platform's own wire (`connectWire` from `@urun-sh/sense`: QUIC, then
 * WebRTC, then WebSocket), each through its public API only:
 *
 *   Sense (front door)  hears the mic, sees the screen, answers the schema's questions ~12 Hz
 *   voice agent         the planner: hears the user only when Sense routes to it, writes the schema
 *   Dexter              free pointer gestures, one planner-written instruction at a time
 *
 * The planner (the voice agent) writes a {@link SenseSchema} per sub-goal through its
 * `set_sense_schema` tool; {@link senseQuestions} turns it into Sense's questions. Sense never writes
 * text: it picks a `state`, one of the planner's fully specified `actions` (a CONTRACT.md `act`, or a
 * Dexter instruction), one of the planner's `reasons`, and answers `done` (the success predicate).
 * The executor switches on `state`: dom and keys run the action through `act`, dexter hands the
 * instruction to Dexter, working waits, done needs `state=done` AND `done=true`, and blocked or
 * voice_agent wakes the voice agent with the reason. A screen unchanged for {@link STUCK_FRAMES}
 * frames after a step wakes it too: stuck is the orchestrator's call, from the frames themselves.
 *
 * Sense listens first. The mic goes to Sense and into {@link MicRing}; on Sense's first stable
 * `route=voice_agent` the ring is replayed into the voice agent from {@link PREROLL_MS} before the
 * utterance began (`input_audio_buffer.append`), then the live remainder streams, so the user never
 * repeats themselves. The s2s voice agent is a duplex engine that owns its turns: it answers once
 * it hears the turn end, no `response.create`.
 */
import { connectWire } from "@urun-sh/sense";

import { type ActResult, parseAct, type Act } from "./act";

/** One realtime session as `@urun-sh/sense`'s `connectWire` returns it. */
export interface Wire {
	sendJson(obj: unknown): void;
	onMessage(cb: (raw: string) => void): void;
	onClose(cb: (code?: number, reason?: string) => void): void;
	close(): Promise<void>;
}

/**
 * Opens one long-lived realtime session for `model` on the platform's auto path (QUIC, then
 * WebRTC, then WebSocket) with `@urun-sh/sense`'s model-agnostic `connectWire`. `base` is the hub's
 * https:// origin; Sense and the voice agent each get one.
 */
export async function dial(base: string, apiKey: string, model: string): Promise<Wire> {
	const wsUrl = `${base.replace(/^http/, "ws")}/v1/realtime?model=${encodeURIComponent(model)}`;
	return connectWire({ transport: "auto", apiBaseUrl: base, apiKey, model, dcid: crypto.randomUUID(), wsUrl });
}

export const STATES = ["working", "done", "dom", "dexter", "keys", "voice_agent", "blocked"] as const;
export type State = (typeof STATES)[number];
export const ROUTES = ["self", "dom", "dexter", "keys", "voice_agent", "done", "blocked"] as const;
export type Route = (typeof ROUTES)[number];

/** One step the planner spells out: a CONTRACT.md `act` (dom, keys) or a Dexter instruction. */
export interface PlannedAction {
	describe: string;
	act?: Record<string, unknown>;
	dexter?: string;
}

/** The planner's schema for one sub-goal: Sense's questions and every option's payload. */
export interface SenseSchema {
	subgoal: string;
	done_rule: string;
	/** When each state applies, for this sub-goal. */
	states: Record<State, string>;
	actions: Record<string, PlannedAction>;
	reasons: Record<string, string>;
}

/** Mic audio kept for the replay: 30 s of 24 kHz PCM16. */
export const RING_MS = 30_000;
/** The replay starts this long before the utterance Sense first heard as speech. */
export const PREROLL_MS = 1_000;
/** A state or route acts once this many consecutive waves agree, or one wave is this sure. */
export const STABLE_WAVES = 2;
/** Unchanged frames after a step that make the orchestrator hand back to the voice agent. */
export const STUCK_FRAMES = 2;
export const SURE_P = 0.8;
/** The option the orchestrator adds to `action` and `reason`: Sense always has a way out, and a choice needs two options. */
export const WAIT = "wait";

const ROUTE_RULES: Record<Route, string> = {
	self: "nothing new from the user; the current screen step goes on",
	dom: "the user asked to click a named control that is on screen",
	dexter: "the user asked for a pointer gesture on screen (drag, draw, scrub)",
	keys: "the user dictated text to type or keys to press",
	voice_agent: "the user asked for something that needs talking, planning or knowledge: a new task, a question, a change of plan",
	done: "the user said the task is finished or thanked the agent",
	blocked: "the user is not talking to the agent, or the audio is unclear",
};

/** The voice agent's one planner tool, registered with `session.update`. */
export const SET_SENSE_SCHEMA_TOOL = {
	type: "function",
	name: "set_sense_schema",
	description:
		"Set what the fast screen loop watches for the current sub-goal. Sense picks among your options many times a second and cannot write text, so spell out every action fully.",
	parameters: {
		type: "object",
		properties: {
			subgoal: { type: "string" },
			done_rule: { type: "string", description: "The success condition as it looks on screen." },
			states: { type: "object", description: `One sentence per state saying when it applies: ${STATES.join(", ")}.` },
			actions: { type: "object", description: "id -> {describe, act} with a CONTRACT act (click/type/key with target), or id -> {describe, dexter} with one concrete gesture." },
			reasons: { type: "object", description: "id -> a short reason Sense may pick when blocked or handing back to you." },
		},
		required: ["subgoal", "done_rule", "states", "actions", "reasons"],
	},
} as const;

/** The schema, or the reason it is not one. */
export function parseSchema(raw: unknown): SenseSchema | string {
	if (typeof raw !== "object" || raw === null) return "the schema is not an object";
	const s = raw as Record<string, unknown>;
	if (typeof s.subgoal !== "string" || typeof s.done_rule !== "string") return "subgoal and done_rule must be strings";
	const states = s.states as Record<string, unknown> | undefined;
	for (const state of STATES) if (typeof states?.[state] !== "string") return `states.${state} must be a sentence`;
	const actions = s.actions as Record<string, PlannedAction> | undefined;
	if (!actions || Object.keys(actions).length === 0) return "at least one action";
	if (WAIT in actions || (s.reasons !== null && typeof s.reasons === "object" && WAIT in s.reasons)) return `"${WAIT}" is the orchestrator's own option id`;
	for (const [id, a] of Object.entries(actions)) {
		if (typeof a?.describe !== "string") return `actions.${id}.describe must be a string`;
		if (a.act === undefined && typeof a.dexter !== "string") return `actions.${id} needs an act or a dexter instruction`;
		if (a.act !== undefined) {
			const act = parseAct(a.act);
			if (typeof act === "string") return `actions.${id}.act: ${act}`;
		}
	}
	const reasons = s.reasons as Record<string, unknown> | undefined;
	if (!reasons || Object.values(reasons).some(r => typeof r !== "string") || Object.keys(reasons).length === 0) return "reasons must map ids to sentences";
	return raw as SenseSchema;
}

/** Sense's instructions envelope for `schema`: what it answers on every wave. */
export function senseQuestions(goal: string, schema: SenseSchema): Record<string, unknown> {
	return {
		questions: {
			state: {
				type: "choice",
				instructions: `Goal: ${goal}. Sub-goal: ${schema.subgoal}. Which state is the agent in, given the screen now?`,
				criteria: Object.fromEntries(STATES.map(state => [state, schema.states[state]])),
			},
			action: {
				type: "choice",
				instructions: "Which action should run next on this screen?",
				criteria: { ...Object.fromEntries(Object.entries(schema.actions).map(([id, a]) => [id, a.describe])), [WAIT]: "no listed action fits this screen" },
			},
			done: { type: "noul", instructions: `Is this true on the screen now: ${schema.done_rule}` },
			reason: { type: "choice", instructions: "If the agent cannot simply go on, why?", criteria: { ...schema.reasons, [WAIT]: "nothing is wrong" } },
			route: { type: "choice", instructions: "Who should handle what the user is saying now?", criteria: ROUTE_RULES },
			speaking: { type: "noul", instructions: "Is the user speaking right now?" },
		},
		hz: 12.5,
	};
}

/** One decision line from Sense's stream. */
export interface Decision {
	id: string;
	choice: string;
	confidence: number;
	t_ms: number;
}

/** The events that end Sense's decision stream; the orchestrator reopens it at once. */
const TURN_ENDS: Record<string, true> = { "response.completed": true, "response.done": true, "response.failed": true, "response.cancelled": true };

/** Sense's decision lines in one wire event: raw on QUIC, inside text deltas on WebSocket. */
export function decisionsIn(event: Record<string, unknown>, carry: { text: string }): Decision[] {
	const lines: unknown[] = [];
	if (event.event === "sense.decision") lines.push(event);
	else if ((event.type === "response.output_text.delta" || event.type === "response.text.delta") && typeof event.delta === "string") {
		carry.text += event.delta;
		let newline = carry.text.indexOf("\n");
		while (newline >= 0) {
			try {
				lines.push(JSON.parse(carry.text.slice(0, newline)));
			} catch {}
			carry.text = carry.text.slice(newline + 1);
			newline = carry.text.indexOf("\n");
		}
	}
	return lines.flatMap(line => {
		const d = line as Record<string, unknown>;
		const id = typeof d.id === "string" ? d.id : d.question;
		return d.event === "sense.decision" && typeof id === "string" && typeof d.choice === "string"
			? [{ id, choice: d.choice, confidence: Number(d.confidence ?? 0), t_ms: Number(d.t_ms ?? 0) }]
			: [];
	});
}

/** A question's answer that acts once it is stable: {@link STABLE_WAVES} agreeing waves, or one {@link SURE_P} sure. */
export class Stable {
	#last = "";
	#run = 0;

	observe(d: Decision): string | undefined {
		this.#run = d.choice === this.#last ? this.#run + 1 : 1;
		this.#last = d.choice;
		return this.#run >= STABLE_WAVES || d.confidence >= SURE_P ? d.choice : undefined;
	}

	reset(): void {
		this.#last = "";
		this.#run = 0;
	}
}

/** The mic's last {@link RING_MS}, by media time, for the replay. */
export class MicRing {
	#chunks: { tMs: number; pcm: Uint8Array }[] = [];

	push(tMs: number, pcm: Uint8Array): void {
		this.#chunks.push({ tMs, pcm });
		while (this.#chunks.length && this.#chunks[0].tMs < tMs - RING_MS) this.#chunks.shift();
	}

	/** Every chunk from `tMs` on. */
	since(tMs: number): Uint8Array[] {
		return this.#chunks.filter(c => c.tMs >= tMs).map(c => c.pcm);
	}
}

export interface OrchestratorOptions {
	goal: string;
	schema: SenseSchema;
	sense: Wire;
	voice: Wire;
	/** Runs one CONTRACT.md act on the shown screen (urun-live's runBrowserAct / runDesktopAct). */
	act(act: Act): Promise<ActResult>;
	/** Hands one instruction to Dexter; resolves when Dexter reports the gesture done. */
	dexter(instruction: string): Promise<void>;
	/** The task ended: done, or the voice agent took it. */
	onEnd?(how: "done"): void;
	log?(line: string): void;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** The orchestrator over its three sessions. Feed it the mic and the screen; it routes and runs steps. */
export class Orchestrator {
	#o: OrchestratorOptions;
	#schema: SenseSchema;
	#ring = new MicRing();
	#carry = { text: "" };
	#wave: Record<string, Decision> = {};
	#state = new Stable();
	#route = new Stable();
	/** Media time of the first speech wave of the utterance now going on (undefined: silence). */
	#utteranceMs: number | undefined;
	/** The voice agent hears the mic live: from Sense's voice_agent route until the user stops. */
	#handed = false;
	/** A step is running, or waits for a frame newer than its own. */
	#busy = false;
	#frameSeq = 0;
	#stepFrame = -1;
	#lastFrame: Uint8Array | undefined;
	#history: string[] = [];
	#unchanged = 0;
	#ended = false;
	#envelope: string;
	/** Sense has a decision stream open; it reopens on every turn end. */
	#turnOpen = false;
	/** The mic's first audio is committed (Sense needs one commit before an audio turn). */
	#committed = false;

	constructor(o: OrchestratorOptions) {
		this.#o = o;
		this.#schema = o.schema;
		o.sense.onMessage(raw => this.#onSense(raw));
		o.voice.onMessage(raw => this.#onVoice(raw));
		o.voice.sendJson({ type: "session.update", session: { type: "realtime", tools: [SET_SENSE_SCHEMA_TOOL] } });
		this.#envelope = JSON.stringify(senseQuestions(o.goal, o.schema));
		o.sense.sendJson({ type: "session.update", session: { modalities: ["text"], instructions: this.#envelope } });
	}

	/** 40 ms of 24 kHz PCM16 mic audio at media time `tMs`; the call's mic streams always (silence too), and it opens Sense's turns. */
	pushMic(tMs: number, pcm: Uint8Array): void {
		this.#ring.push(tMs, pcm);
		const append = { type: "input_audio_buffer.append", audio: b64(pcm) };
		this.#o.sense.sendJson(append);
		if (this.#handed) this.#o.voice.sendJson(append);
		if (!this.#committed) {
			this.#committed = true;
			this.#o.sense.sendJson({ type: "input_audio_buffer.commit" });
		}
		if (!this.#turnOpen) this.#openTurn();
	}

	/** A new screen frame (JPEG, at most 256 kB): to Sense now, and the latest kept for the voice agent. */
	pushFrame(jpeg: Uint8Array): void {
		const same = this.#lastFrame !== undefined && Buffer.compare(Buffer.from(jpeg), Buffer.from(this.#lastFrame)) === 0;
		this.#lastFrame = jpeg;
		this.#frameSeq += 1;
		if (this.#stepFrame >= 0) this.#unchanged = same ? this.#unchanged + 1 : 0;
		this.#o.sense.sendJson(userItem({ type: "input_image", jpeg }));
		// Stuck is the orchestrator's call, not Sense's: told "the screen did not change" as text, Sense
		// escalated 0 of 2 times in the 4227 screen run; it reads the screen, not the history.
		if (this.#unchanged >= STUCK_FRAMES && !this.#busy && !this.#ended) this.#wake("voice_agent", `the screen did not change after the last action, ${this.#unchanged} frames in a row`);
	}

	/** One `response.create` opens Sense's continuing decision stream under the current envelope. */
	#openTurn(): void {
		this.#turnOpen = true;
		this.#o.sense.sendJson({ type: "response.create", response: { instructions: this.#envelope, max_output_tokens: 250_000 } });
	}

	/** A new schema: registered, and the running turn cancelled so the next one (opened on its end) asks it. */
	#ask(): void {
		this.#envelope = JSON.stringify(senseQuestions(this.#o.goal, this.#schema));
		this.#o.sense.sendJson({ type: "session.update", session: { modalities: ["text"], instructions: this.#envelope } });
		if (this.#turnOpen) this.#o.sense.sendJson({ type: "response.cancel" });
		this.#state.reset();
	}

	#onSense(raw: string): void {
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(raw);
		} catch {
			return;
		}
		if (typeof event.type === "string" && TURN_ENDS[event.type]) {
			// The next mic chunk, 40 ms on, opens the next turn under the envelope current then.
			this.#turnOpen = false;
			return;
		}
		if (event.type === "error") this.#o.log?.(`[orchestrator] sense: ${JSON.stringify(event.error)}`);
		for (const d of decisionsIn(event, this.#carry)) {
			this.#wave[d.id] = d;
			if (d.id === "speaking") this.#onSpeaking(d);
			else if (d.id === "route") this.#onRoute(d);
			else if (d.id === "state") this.#onState(d);
		}
	}

	#onSpeaking(d: Decision): void {
		if (d.choice === "true" && this.#utteranceMs === undefined) this.#utteranceMs = d.t_ms;
		if (d.choice === "false" && d.confidence >= SURE_P) {
			this.#utteranceMs = undefined;
			// The voice agent heard the turn end itself (duplex); the mic is Sense's alone again.
			this.#handed = false;
			this.#route.reset();
		}
	}

	#onRoute(d: Decision): void {
		if (this.#route.observe(d) !== "voice_agent" || this.#handed) return;
		this.#handed = true;
		const from = (this.#utteranceMs ?? d.t_ms) - PREROLL_MS;
		for (const pcm of this.#ring.since(from)) this.#o.voice.sendJson({ type: "input_audio_buffer.append", audio: b64(pcm) });
		this.#o.log?.(`[orchestrator] route voice_agent: replayed the mic from ${from} ms`);
	}

	#onState(d: Decision): void {
		const state = this.#state.observe(d) as State | undefined;
		if (!state || this.#busy || this.#ended) return;
		// A wave about a frame older than the last step's result is stale.
		if (this.#stepFrame >= 0 && this.#frameSeq <= this.#stepFrame) return;
		if (state === "done") {
			if (this.#wave.done?.choice !== "true") return;
			this.#ended = true;
			this.#o.onEnd?.("done");
			return;
		}
		if (state === "working") return;
		if (state === "blocked" || state === "voice_agent") {
			this.#wake(state, this.#schema.reasons[this.#wave.reason?.choice ?? ""] ?? state);
			return;
		}
		const id = this.#wave.action?.choice;
		const action = id ? this.#schema.actions[id] : undefined;
		if (action) void this.#run(action);
	}

	async #run(action: PlannedAction): Promise<void> {
		this.#busy = true;
		this.#stepFrame = this.#frameSeq;
		try {
			if (action.dexter !== undefined) await this.#o.dexter(action.dexter);
			else {
				const act = parseAct(action.act ?? {});
				if (typeof act === "string") throw new Error(act);
				const result = await this.#o.act(act);
				if (!result.ok) throw new Error(result.error ?? "act failed");
			}
			this.#history.push(action.describe);
		} catch (error) {
			this.#history.push(`FAILED: ${action.describe} (${error instanceof Error ? error.message : String(error)})`);
		} finally {
			this.#o.sense.sendJson(userItem({ type: "input_text", text: `Steps so far: ${this.#history.join("; ")}.` }));
			this.#busy = false;
		}
	}

	/** Wakes the voice agent: why, the steps so far and the latest frame. */
	#wake(state: State, reason: string): void {
		this.#busy = true;
		const text = `[fast loop] ${state}: ${reason}. Goal: ${this.#o.goal}. Sub-goal: ${this.#schema.subgoal}. Steps so far: ${this.#history.join("; ") || "none"}. Answer with set_sense_schema.`;
		this.#o.voice.sendJson(userItem({ type: "input_text", text }));
		if (this.#lastFrame) this.#o.voice.sendJson(userItem({ type: "input_image", jpeg: this.#lastFrame }));
	}

	#onVoice(raw: string): void {
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(raw);
		} catch {
			return;
		}
		if (event.type !== "response.function_call_arguments.done" || event.name !== "set_sense_schema") return;
		let schema: SenseSchema | string;
		try {
			schema = parseSchema(JSON.parse(String(event.arguments)));
		} catch {
			schema = "the arguments are not JSON";
		}
		if (typeof schema !== "string") {
			this.#schema = schema;
			this.#busy = false;
			// A new plan starts unstuck: the next step's own frames count again.
			this.#unchanged = 0;
			this.#stepFrame = -1;
			this.#ask();
		}
		this.#o.voice.sendJson({
			type: "conversation.item.create",
			item: { type: "function_call_output", call_id: event.call_id, output: JSON.stringify(typeof schema === "string" ? { ok: false, error: schema } : { ok: true }) },
		});
	}
}

/** A user message item for Sense's or the voice agent's conversation: a frame or a line of context. */
function userItem(content: { type: "input_image"; jpeg: Uint8Array } | { type: "input_text"; text: string }): Record<string, unknown> {
	const part = content.type === "input_image" ? { type: "input_image", image_url: `data:image/jpeg;base64,${b64(content.jpeg)}` } : content;
	return { type: "conversation.item.create", item: { type: "message", role: "user", content: [part] } };
}
