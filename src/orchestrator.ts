/**
 * ⚡ The Sense-first orchestrator (item 4227): fast mode's client-side loop. It holds two Sense
 * sessions over the platform's own wire (`connectWire` from `@urun-sh/sense`: QUIC, then WebRTC,
 * then WebSocket) and drives the call's voice session, which runs in planner configuration while
 * fast mode is on:
 *
 *   Sense, screen   sees the shared screen; answers the plan's state, action, done and reason
 *   Sense, audio    hears the mic; answers route and speaking
 *   voice agent     the planner: hears the user only when Sense routes to it, answers with a plan
 *
 * Screen and audio are separate Sense sessions, and every changed frame gets a fresh screen turn
 * (the running one is cancelled, the next opens on its end): a held turn kept answering about an
 * old screen, and mic audio on a screen turn misread the screen (item 4227's two stream blockers).
 *
 * The planner (the voice agent) answers each wake with one JSON {@link SenseSchema} in its reply
 * text ({@link PLANNER_INSTRUCTIONS}); {@link screenQuestions} turns it into Sense's questions.
 * Sense never writes text: it picks a `state`, one of the planner's fully specified `actions` (a
 * CONTRACT.md `act`, or a Dexter instruction), one of the planner's `reasons`, and answers `done`
 * (the success predicate). The executor switches on `state`: dom and keys run the action through
 * `act`, dexter hands the instruction to Dexter, working waits, done needs `state=done` AND
 * `done=true`, and blocked or voice_agent wakes the voice agent with the reason. A screen unchanged
 * for {@link STUCK_FRAMES} frames after a step wakes it too: stuck is the orchestrator's call.
 *
 * Sense listens first. The mic goes to Sense and into {@link MicRing}; on Sense's first stable
 * `route=voice_agent` the ring is replayed into the voice agent from {@link PREROLL_MS} before the
 * utterance began, then the live remainder streams, so the user never repeats themselves.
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
	goal: string;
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

/**
 * The voice session's instructions while fast mode is on: it is the planner. The public live
 * surface takes instructions only at `session.start` (`session.update` refuses them), so the
 * fast-mode toggle starts the call's session again with these.
 */
export const PLANNER_INSTRUCTIONS = [
	"You plan for a fast screen loop that drives the user's shared screen. Sense, a small model, watches the screen and picks among your options many times a second; it cannot write text, so you spell out every option fully.",
	"When the user asks for a task, or a message starting [fast loop] arrives, answer with exactly one JSON object and nothing else:",
	`{"goal": the user's whole task, "subgoal": the part to do now, "done_rule": the success condition as it looks on screen, "states": one sentence per state saying when it applies (${STATES.join(", ")}), "actions": id -> {"describe": what Sense sees that makes it the next action, "act": a CONTRACT act ({"kind": "click"|"type"|"key"|..., "target": {"css"|"role"|"name": ...}, "text": ...})} or {"describe": ..., "dexter": one concrete pointer gesture}, "reasons": id -> a short reason Sense may pick when blocked or handing back to you}.`,
	`Never use the id "wait": it is the loop's own.`,
].join("\n");

/** The schema, or the reason it is not one. */
export function parseSchema(raw: unknown): SenseSchema | string {
	if (typeof raw !== "object" || raw === null) return "the schema is not an object";
	const s = raw as Record<string, unknown>;
	if (typeof s.goal !== "string" || typeof s.subgoal !== "string" || typeof s.done_rule !== "string") return "goal, subgoal and done_rule must be strings";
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

/** Sense's screen envelope for `schema`: what it answers on every wave of a screen turn. */
export function screenQuestions(schema: SenseSchema): Record<string, unknown> {
	return {
		questions: {
			state: {
				type: "choice",
				instructions: `Goal: ${schema.goal}. Sub-goal: ${schema.subgoal}. Which state is the agent in, given the screen now?`,
				criteria: Object.fromEntries(STATES.map(state => [state, schema.states[state]])),
			},
			action: {
				type: "choice",
				instructions: "Which action should run next on this screen?",
				criteria: { ...Object.fromEntries(Object.entries(schema.actions).map(([id, a]) => [id, a.describe])), [WAIT]: "no listed action fits this screen" },
			},
			done: { type: "noul", instructions: `Is this true on the screen now: ${schema.done_rule}` },
			reason: { type: "choice", instructions: "If the agent cannot simply go on, why?", criteria: { ...schema.reasons, [WAIT]: "nothing is wrong" } },
		},
		hz: 12.5,
	};
}

/** Sense's audio envelope: who handles what the user says, and whether they are speaking. */
export const AUDIO_QUESTIONS = {
	questions: {
		route: { type: "choice", instructions: "Who should handle what the user is saying now?", criteria: ROUTE_RULES },
		speaking: { type: "noul", instructions: "Is the user speaking right now?" },
	},
	hz: 12.5,
};

/** Every complete top-level JSON object in `text`, and the unfinished one it ends in ("" if none). */
export function jsonObjects(text: string): { objects: unknown[]; rest: string } {
	const objects: unknown[] = [];
	let start = -1;
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (c === "\\") escaped = true;
			else if (c === '"') inString = false;
		} else if (c === '"' && depth > 0) inString = true;
		else if (c === "{") {
			if (depth === 0) start = i;
			depth += 1;
		} else if (c === "}" && depth > 0) {
			depth -= 1;
			if (depth === 0) {
				try {
					objects.push(JSON.parse(text.slice(start, i + 1)));
				} catch {}
			}
		}
	}
	return { objects, rest: depth > 0 ? text.slice(start) : "" };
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

/** The call's voice session, as the orchestrator drives it while fast mode is on. */
export interface VoiceAgent {
	/** One chunk of mic audio: the replay of the utterance Sense routed, then the live mic. */
	hear(pcm: Uint8Array): void;
	/** A line of context, with the latest frame when there is one: the planner's wake. */
	tell(text: string, jpeg?: Uint8Array): void;
}

export interface OrchestratorOptions {
	/** Sense on the shared screen: a fresh turn per changed frame. */
	screen: Wire;
	/** Sense on the mic: its own session, so audio never rides a screen turn. */
	audio: Wire;
	voice: VoiceAgent;
	/** Runs one CONTRACT.md act on the shown screen (urun-live's runBrowserAct / runDesktopAct). */
	act(act: Act): Promise<ActResult>;
	/** Hands one instruction to Dexter; resolves when Dexter reports the gesture done. Without it, plans with Dexter actions are refused. */
	dexter?(instruction: string): Promise<void>;
	/** The task ended: done. */
	onEnd?(how: "done"): void;
	log?(line: string): void;
}

const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

/** The orchestrator over its sessions. Feed it the mic, the screen and the planner's reply text; it routes and runs steps. */
export class Orchestrator {
	#o: OrchestratorOptions;
	/** The plan now running; none until the planner's first. */
	#schema: SenseSchema | undefined;
	#ring = new MicRing();
	#screenCarry = { text: "" };
	#audioCarry = { text: "" };
	#wave: Record<string, Decision> = {};
	#state = new Stable();
	#route = new Stable();
	/** Media time of the first speech wave of the utterance now going on (undefined: silence). */
	#utteranceMs: number | undefined;
	/** The voice agent hears the mic live: from Sense's voice_agent route until the user stops. */
	#handed = false;
	/** A step is running, or the loop waits for the planner. */
	#busy = false;
	#frameSeq = 0;
	#stepFrame = -1;
	#lastFrame: Uint8Array | undefined;
	#history: string[] = [];
	#unchanged = 0;
	#ended = false;
	/** Sense has a screen turn open; a changed frame cancels it and the next opens on its end. */
	#screenTurn = false;
	#reopenScreen = false;
	/** Sense has an audio turn open; the next mic chunk opens one after it ends. */
	#audioTurn = false;
	/** The mic's first audio is committed (Sense needs one commit before an audio turn). */
	#committed = false;
	/** The planner's reply text not yet read as a plan. */
	#reply = "";

	constructor(o: OrchestratorOptions) {
		this.#o = o;
		o.screen.onMessage(raw => this.#onScreen(raw));
		o.audio.onMessage(raw => this.#onAudio(raw));
		o.audio.sendJson({ type: "session.update", session: { modalities: ["text"], instructions: JSON.stringify(AUDIO_QUESTIONS) } });
	}

	/** 40 ms of 24 kHz PCM16 mic audio at media time `tMs`; the call's mic streams always (silence too). */
	pushMic(tMs: number, pcm: Uint8Array): void {
		this.#ring.push(tMs, pcm);
		this.#o.audio.sendJson({ type: "input_audio_buffer.append", audio: b64(pcm) });
		if (this.#handed) this.#o.voice.hear(pcm);
		if (!this.#committed) {
			this.#committed = true;
			this.#o.audio.sendJson({ type: "input_audio_buffer.commit" });
		}
		if (!this.#audioTurn) {
			this.#audioTurn = true;
			this.#o.audio.sendJson({ type: "response.create", response: { instructions: JSON.stringify(AUDIO_QUESTIONS), max_output_tokens: 250_000 } });
		}
	}

	/** A new screen frame (JPEG, at most 256 kB): to Sense now, and the latest kept for the voice agent. */
	pushFrame(jpeg: Uint8Array): void {
		const same = this.#lastFrame !== undefined && Buffer.compare(Buffer.from(jpeg), Buffer.from(this.#lastFrame)) === 0;
		this.#lastFrame = jpeg;
		this.#frameSeq += 1;
		if (this.#stepFrame >= 0) this.#unchanged = same ? this.#unchanged + 1 : 0;
		this.#o.screen.sendJson(userItem({ type: "input_image", jpeg }));
		if (!same) this.#freshScreenTurn();
		// Stuck is the orchestrator's call, not Sense's: told "the screen did not change" as text, Sense
		// escalated 0 of 2 times in the 4227 screen run; it reads the screen, not the history.
		if (this.#unchanged >= STUCK_FRAMES && !this.#busy && !this.#ended) this.#wake("voice_agent", `the screen did not change after the last action, ${this.#unchanged} frames in a row`);
	}

	/**
	 * Text of the voice agent's reply as it arrives. In fast mode the voice agent is the planner: each
	 * complete JSON object in its reply is a plan; one that is not a valid plan is sent back with why.
	 */
	plannerText(delta: string): void {
		const { objects, rest } = jsonObjects(this.#reply + delta);
		this.#reply = rest;
		for (const raw of objects) {
			const schema = parseSchema(raw);
			const refusal =
				typeof schema === "string" ? schema : !this.#o.dexter && Object.values(schema.actions).some(a => a.act === undefined) ? "this call has no Dexter: give every action a CONTRACT act" : undefined;
			if (refusal || typeof schema === "string") {
				this.#o.voice.tell(`[fast loop] that plan was refused: ${refusal}. Answer with one corrected JSON plan.`);
				continue;
			}
			this.#schema = schema;
			this.#busy = false;
			// A new plan starts unstuck: the next step's own frames count again.
			this.#unchanged = 0;
			this.#stepFrame = -1;
			this.#state.reset();
			this.#o.screen.sendJson({ type: "session.update", session: { modalities: ["text"], instructions: this.#envelope() } });
			this.#freshScreenTurn();
		}
	}

	#envelope(): string {
		return this.#schema ? JSON.stringify(screenQuestions(this.#schema)) : "";
	}

	/** A fresh screen turn under the current plan: the running one is cancelled and the next opens on its end. */
	#freshScreenTurn(): void {
		if (!this.#schema || this.#lastFrame === undefined) return;
		if (this.#screenTurn) {
			this.#reopenScreen = true;
			this.#o.screen.sendJson({ type: "response.cancel" });
			return;
		}
		this.#screenTurn = true;
		this.#o.screen.sendJson({ type: "response.create", response: { instructions: this.#envelope(), max_output_tokens: 250_000 } });
	}

	/** The wire event, or undefined when it is not JSON. */
	#parse(raw: string): Record<string, unknown> | undefined {
		try {
			return JSON.parse(raw);
		} catch {
			return undefined;
		}
	}

	#onScreen(raw: string): void {
		const event = this.#parse(raw);
		if (!event) return;
		if (typeof event.type === "string" && TURN_ENDS[event.type]) {
			this.#screenTurn = false;
			if (this.#reopenScreen) {
				this.#reopenScreen = false;
				this.#freshScreenTurn();
			}
			return;
		}
		if (event.type === "error") this.#o.log?.(`[orchestrator] sense screen: ${JSON.stringify(event.error)}`);
		for (const d of decisionsIn(event, this.#screenCarry)) {
			this.#wave[d.id] = d;
			if (d.id === "state") this.#onState(d);
		}
	}

	#onAudio(raw: string): void {
		const event = this.#parse(raw);
		if (!event) return;
		if (typeof event.type === "string" && TURN_ENDS[event.type]) {
			// The next mic chunk, 40 ms on, opens the next turn.
			this.#audioTurn = false;
			return;
		}
		if (event.type === "error") this.#o.log?.(`[orchestrator] sense audio: ${JSON.stringify(event.error)}`);
		for (const d of decisionsIn(event, this.#audioCarry)) {
			if (d.id === "speaking") this.#onSpeaking(d);
			else if (d.id === "route") this.#onRoute(d);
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
		for (const pcm of this.#ring.since(from)) this.#o.voice.hear(pcm);
		this.#o.log?.(`[orchestrator] route voice_agent: replayed the mic from ${from} ms`);
	}

	#onState(d: Decision): void {
		const state = this.#state.observe(d) as State | undefined;
		const schema = this.#schema;
		if (!state || !schema || this.#busy || this.#ended) return;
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
			this.#wake(state, schema.reasons[this.#wave.reason?.choice ?? ""] ?? state);
			return;
		}
		const id = this.#wave.action?.choice;
		const action = id ? schema.actions[id] : undefined;
		if (action) void this.#run(action);
	}

	async #run(action: PlannedAction): Promise<void> {
		this.#busy = true;
		this.#stepFrame = this.#frameSeq;
		try {
			if (action.dexter !== undefined && this.#o.dexter) await this.#o.dexter(action.dexter);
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
			this.#busy = false;
		}
	}

	/** Wakes the planner: why, the steps so far and the latest frame. The loop waits for its next plan. */
	#wake(state: State, reason: string): void {
		this.#busy = true;
		const schema = this.#schema;
		const task = schema ? ` Goal: ${schema.goal}. Sub-goal: ${schema.subgoal}.` : "";
		this.#o.voice.tell(`[fast loop] ${state}: ${reason}.${task} Steps so far: ${this.#history.join("; ") || "none"}. Answer with one JSON plan.`, this.#lastFrame);
	}
}

/** A user message item for Sense's or the voice agent's conversation: a frame or a line of context. */
function userItem(content: { type: "input_image"; jpeg: Uint8Array } | { type: "input_text"; text: string }): Record<string, unknown> {
	const part = content.type === "input_image" ? { type: "input_image", image_url: `data:image/jpeg;base64,${b64(content.jpeg)}` } : content;
	return { type: "conversation.item.create", item: { type: "message", role: "user", content: [part] } };
}
