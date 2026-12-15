/**
 * ⚡ Fast mode's front door: Sense hears the caller first. The mic streams into a Sense session
 * (`@urun-sh/sense`) and into {@link MicRing}. Sense answers, many times a second, who the caller's words
 * are for (`route`) and whether their turn just ended: the trained end-of-turn head `eou_prob`, read with
 * the live voice agent's own rule ({@link turnEnded}). The planner hears nothing until the route, stable,
 * says the caller is talking to the agent ({@link TO_PLANNER}). Then the ring is replayed into the planner
 * from {@link PREROLL_MS} before the utterance began (Sense's routes land up to seconds after the words),
 * and the live mic follows through the turn's end and the pause after it, which the planner's own ASR ends
 * the turn on. The next utterance Sense hears is Sense's alone again until its route is stable.
 */
import { Sense, type Session, type Wave } from "@urun-sh/sense";

/** Sense on the realtime wire. */
export const SENSE_MODEL = "sense-latest:bf16";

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

/**
 * Opens Sense's session with the front door's questions; `base` is the hub's https:// origin. The
 * turn questions are the live voice agent's (examples qwen-voice-sense `sense-questions.ts`), worded as there.
 */
export function openSense(base: string, apiKey: string): Session {
	const app = new Sense({ apiKey, baseUrl: base.replace(/^http/, "ws"), model: SENSE_MODEL });
	app.choice("route", { instructions: "Who should handle what the user is saying now?", criteria: ROUTE_RULES });
	app.noul("eou_prob", {
		instructions: "Did the current speaker just finish their turn?",
		criteria: { true: "the turn just ended", false: "the turn continues, a pause and not an end" },
	});
	app.noul("user_speaking", {
		instructions: "Is a human speaking in this audio right now?",
		criteria: { true: "human speech", false: "silence or non-speech" },
	});
	app.noul("mid_sentence_pause", {
		instructions: "Is the user pausing in the middle of a sentence, with more to say?",
		criteria: { true: "pausing mid-sentence", false: "the sentence is finished" },
	});
	app.noul("thought_complete", {
		instructions: "Has the user finished saying a complete thought or question?",
		criteria: { true: "a complete thought", false: "the thought is unfinished" },
	});
	return app.session();
}

/** P(the turn just ended) a wave must reach to end it (qwen-voice-sense `Tuning.eou_commit_p`). */
export const EOU_P = 0.7;
/** Above this P(speaking) someone is speaking: an utterance starts, and no turn ends. */
export const SPEAKING_P = 0.5;

/**
 * The live voice agent's one-wave end-of-turn rule (qwen-voice-sense `policies._turn_finished`): the turn
 * just ended, nobody is speaking, the caller is not pausing mid-sentence and the thought is complete.
 */
export function turnEnded(wave: Wave): boolean {
	return (
		wave.result("eou_prob").p >= EOU_P &&
		wave.result("user_speaking").p <= SPEAKING_P &&
		wave.result("mid_sentence_pause").p <= 0.5 &&
		wave.result("thought_complete").p > 0.5
	);
}

/** Mic audio kept for the replay: 30 s. */
export const RING_MS = 30_000;
/** The replay starts this long before the wave that first heard the caller's utterance. */
export const PREROLL_MS = 1_000;
/** A route acts once this many consecutive waves agree. */
export const STABLE_WAVES = 2;
/** 24 kHz mono PCM16. */
const BYTES_PER_MS = 48;

/** The route once {@link STABLE_WAVES} consecutive waves agree on it. */
class Stable {
	#last = "";
	#run = 0;

	observe(choice: string): string | undefined {
		this.#run = choice === this.#last ? this.#run + 1 : 1;
		this.#last = choice;
		return this.#run >= STABLE_WAVES ? choice : undefined;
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

/** What the front door needs of a Sense session: {@link Session} is one. */
export interface SenseLane {
	attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<unknown>;
	run(): AsyncIterable<Wave>;
	close(): Promise<void>;
}

export interface FrontDoorOptions {
	/** Sense's session with the questions {@link openSense} asks; the front door owns it. */
	sense: SenseLane;
	/** One chunk of mic audio for the planner: the replay of the routed utterance, then the live mic. */
	planner: (pcm: Uint8Array) => void;
	log?: (line: string) => void;
}

export class FrontDoor {
	#o: FrontDoorOptions;
	#ring = new MicRing();
	#route = new Stable();
	/** Media time of the next mic chunk, from the first one Sense got. */
	#mediaMs = 0;
	/** Mic chunks Sense has not taken yet, and the wake for its pump. */
	#queue: Uint8Array[] = [];
	#wake: (() => void) | undefined;
	#closed = false;
	/** Media time of the wave that first heard the caller's latest utterance (undefined before any). */
	#utteranceMs: number | undefined;
	/** Sense ended the latest utterance's turn; the next speech starts a new utterance. */
	#ended = false;
	/** The planner hears the live mic, from the routed utterance through the pause after it. */
	#handed = false;

	constructor(o: FrontDoorOptions) {
		this.#o = o;
		void o.sense.attach({ audio: this.#chunks() });
		void this.#read();
	}

	/** One chunk of the caller's 24 kHz PCM16 mic; the call's mic streams always (silence too). */
	hear(pcm: Uint8Array): void {
		this.#ring.push(this.#mediaMs, pcm);
		this.#mediaMs += pcm.length / BYTES_PER_MS;
		this.#queue.push(pcm);
		this.#wake?.();
		if (this.#handed) this.#o.planner(pcm);
	}

	close(): Promise<void> {
		this.#closed = true;
		this.#wake?.();
		return this.#o.sense.close();
	}

	async *#chunks(): AsyncGenerator<Uint8Array> {
		while (!this.#closed) {
			const pcm = this.#queue.shift();
			if (pcm) {
				yield pcm;
				continue;
			}
			await new Promise<void>(resolve => {
				this.#wake = resolve;
			});
			this.#wake = undefined;
		}
	}

	async #read(): Promise<void> {
		for await (const wave of this.#o.sense.run()) this.#onWave(wave);
	}

	#onWave(wave: Wave): void {
		if (wave.result("user_speaking").p > SPEAKING_P && (this.#utteranceMs === undefined || this.#ended)) {
			// A new utterance: the planner had its turn and the pause after it; this one is Sense's to route.
			this.#utteranceMs = wave.tMs;
			this.#ended = false;
			this.#handed = false;
			this.#route.reset();
		} else if (this.#utteranceMs !== undefined && !this.#ended && turnEnded(wave)) {
			this.#ended = true;
			this.#o.log?.(`[front door] turn ended at ${wave.tMs} ms`);
		}
		const route = this.#route.observe(String(wave.result("route").value));
		if (route === undefined || !TO_PLANNER[route] || this.#handed || this.#utteranceMs === undefined) return;
		this.#handed = true;
		const from = this.#utteranceMs - PREROLL_MS;
		for (const pcm of this.#ring.since(from)) this.#o.planner(pcm);
		this.#o.log?.(`[front door] route ${route} at ${wave.tMs} ms: the planner hears the caller from ${from} ms`);
	}
}
