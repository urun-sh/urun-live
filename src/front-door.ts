/**
 * ⚡ Fast mode's front door: Sense hears the caller first. The mic streams into a Sense realtime
 * session (over the platform's own wire, `connectWire` from `@urun-sh/sense`) and into
 * {@link MicRing}. The planner hears nothing until Sense's route, stable, says the caller is talking
 * to the agent ({@link TO_PLANNER}). Then the ring is replayed into the planner from
 * {@link PREROLL_MS} before the caller's latest utterance began (the mic's own level marks it, as
 * {@link voiced}: Sense's routes land up to seconds after the words) and the live mic follows, so the
 * caller never repeats themselves. Once the mic has been quiet {@link SILENCE_MS}, it is Sense's alone
 * again: the planner has heard the pause its own turn detection ends the turn on.
 */
import { connectWire } from "@urun-sh/sense";

import { voiced } from "./audio-sync";

/** Sense on the realtime wire. */
export const SENSE_REALTIME_MODEL = "sense-latest:bf16";

/** One realtime session as `@urun-sh/sense`'s `connectWire` returns it. */
export interface Wire {
	sendJson(obj: unknown): void;
	onMessage(cb: (raw: string) => void): void;
	onClose(cb: (code?: number, reason?: string) => void): void;
	close(): Promise<void>;
}

/** Opens Sense's realtime session on the platform's auto path (QUIC, then WebRTC, then WebSocket); `base` is the hub's https:// origin. */
export async function dialSense(base: string, apiKey: string): Promise<Wire> {
	const model = SENSE_REALTIME_MODEL;
	const wsUrl = `${base.replace(/^http/, "ws")}/v1/realtime?model=${encodeURIComponent(model)}`;
	return connectWire({ transport: "auto", apiBaseUrl: base, apiKey, model, dcid: crypto.randomUUID(), wsUrl });
}

/** Who Sense says should handle what the caller is saying now. */
const ROUTE_RULES = {
	self: "nothing new from the user; the current screen step goes on",
	dom: "the user asked to click a named control that is on screen",
	dexter: "the user asked for a pointer gesture on screen (drag, draw, scrub)",
	keys: "the user dictated text to type or keys to press",
	voice_agent: "the user asked for something that needs talking, planning or knowledge: a new task, a question, a change of plan",
	done: "the user said the task is finished or thanked the agent",
	blocked: "the user is not talking to the agent, or the audio is unclear",
};

/** The routes that hand the turn to the planner: every one but "nothing new" and "not for the agent". */
export const TO_PLANNER: Record<string, true> = { dom: true, dexter: true, keys: true, voice_agent: true, done: true };

export const AUDIO_QUESTIONS = {
	questions: { route: { type: "choice", instructions: "Who should handle what the user is saying now?", criteria: ROUTE_RULES } },
	hz: 12.5,
};

/** Mic audio kept for the replay: 30 s. */
export const RING_MS = 30_000;
/** The replay starts this long before the caller's latest utterance. */
export const PREROLL_MS = 1_000;
/** This long without a voiced mic chunk ends an utterance; the planner, handed one, hears the pause through. */
export const SILENCE_MS = 1_000;
/** A route acts once this many consecutive waves agree. */
export const STABLE_WAVES = 2;
/** 24 kHz mono PCM16. */
const BYTES_PER_MS = 48;

/** One decision line from Sense's stream. */
export interface Decision {
	id: string;
	choice: string;
	t_ms: number;
}

/** The events that end Sense's decision stream; the next mic chunk reopens it. */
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
			? [{ id, choice: d.choice, t_ms: Number(d.t_ms ?? 0) }]
			: [];
	});
}

/** The route once {@link STABLE_WAVES} consecutive waves agree on it. */
class Stable {
	#last = "";
	#run = 0;

	observe(d: Decision): string | undefined {
		this.#run = d.choice === this.#last ? this.#run + 1 : 1;
		this.#last = d.choice;
		return this.#run >= STABLE_WAVES ? d.choice : undefined;
	}

	reset(): void {
		this.#last = "";
		this.#run = 0;
	}
}

/** The mic's last {@link RING_MS}, by media time, for the replay. */
class MicRing {
	#chunks: { tMs: number; pcm: Uint8Array }[] = [];

	push(tMs: number, pcm: Uint8Array): void {
		this.#chunks.push({ tMs, pcm });
		while (this.#chunks.length && this.#chunks[0].tMs < tMs - RING_MS) this.#chunks.shift();
	}

	since(tMs: number): Uint8Array[] {
		return this.#chunks.filter(c => c.tMs >= tMs).map(c => c.pcm);
	}
}

export interface FrontDoorOptions {
	/** Sense's realtime session; the front door owns it. */
	sense: Wire;
	/** One chunk of mic audio for the planner: the replay of the routed utterance, then the live mic. */
	planner: (pcm: Uint8Array) => void;
	log?: (line: string) => void;
}

export class FrontDoor {
	#o: FrontDoorOptions;
	#ring = new MicRing();
	#carry = { text: "" };
	#route = new Stable();
	/** Media time of the next mic chunk, from the first one Sense got. */
	#mediaMs = 0;
	/** Media time the caller's latest utterance began, going on or just ended (undefined before any). */
	#utteranceMs: number | undefined;
	/** Media time of the latest voiced mic chunk. */
	#voicedMs: number | undefined;
	/** The utterance the planner was last handed: Sense routing it again after the hand-back does not replay it twice. */
	#handedUtteranceMs: number | undefined;
	/** The planner hears the live mic. */
	#handed = false;
	/** Sense has a decision turn open; the next mic chunk opens one after it ends. */
	#turn = false;
	#committed = false;

	constructor(o: FrontDoorOptions) {
		this.#o = o;
		o.sense.onMessage(raw => this.#onMessage(raw));
		o.sense.sendJson({ type: "session.update", session: { modalities: ["text"], instructions: JSON.stringify(AUDIO_QUESTIONS) } });
	}

	/** One chunk of the caller's 24 kHz PCM16 mic; the call's mic streams always (silence too). */
	hear(pcm: Uint8Array): void {
		const tMs = this.#mediaMs;
		this.#mediaMs += pcm.length / BYTES_PER_MS;
		this.#ring.push(tMs, pcm);
		if (voiced(pcm)) {
			if (this.#voicedMs === undefined || tMs - this.#voicedMs > SILENCE_MS) {
				this.#utteranceMs = tMs;
				if (!this.#handed) this.#route.reset();
			}
			this.#voicedMs = tMs;
		}
		const sense = this.#o.sense;
		sense.sendJson({ type: "input_audio_buffer.append", audio: Buffer.from(pcm).toString("base64") });
		if (this.#handed) {
			this.#o.planner(pcm);
			if (this.#voicedMs === undefined || tMs - this.#voicedMs >= SILENCE_MS) this.#handBack();
		}
		if (!this.#committed) {
			this.#committed = true;
			sense.sendJson({ type: "input_audio_buffer.commit" });
		}
		if (!this.#turn) {
			this.#turn = true;
			sense.sendJson({ type: "response.create", response: { instructions: JSON.stringify(AUDIO_QUESTIONS), max_output_tokens: 250_000 } });
		}
	}

	close(): Promise<void> {
		return this.#o.sense.close();
	}

	#onMessage(raw: string): void {
		let event: Record<string, unknown>;
		try {
			event = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			return;
		}
		if (typeof event.type === "string" && TURN_ENDS[event.type]) {
			this.#turn = false;
			return;
		}
		if (event.type === "error") this.#o.log?.(`[front door] sense: ${JSON.stringify(event.error)}`);
		for (const d of decisionsIn(event, this.#carry)) if (d.id === "route") this.#onRoute(d);
	}

	/** A route can land after the caller stopped: the utterance that just ended is replayed, then the live mic until the pause. */
	#onRoute(d: Decision): void {
		const route = this.#route.observe(d);
		if (route === undefined || !TO_PLANNER[route] || this.#handed) return;
		if (this.#utteranceMs !== undefined && this.#utteranceMs === this.#handedUtteranceMs) return;
		this.#handed = true;
		this.#handedUtteranceMs = this.#utteranceMs;
		const from = (this.#utteranceMs ?? d.t_ms) - PREROLL_MS;
		for (const pcm of this.#ring.since(from)) this.#o.planner(pcm);
		this.#o.log?.(`[front door] route ${route}: the planner hears the caller from ${from} ms`);
	}

	#handBack(): void {
		this.#handed = false;
		this.#route.reset();
	}
}
