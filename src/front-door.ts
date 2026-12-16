/**
 * ⚡ Fast mode's front door: the call's one Sense session, an app of modules (module.ts). The mic
 * streams into it as it arrives and Sense answers, every wave (about 80 ms), each module's arming
 * condition plus whether someone is speaking. A module whose answer turns true fires: its code runs on
 * the shown screen at once. The escalation module's answer does not fire on its own: it marks the
 * utterance as a task, and when the caller stops speaking with no other module having covered it, the
 * front door hands the utterance's audio (from the mic ring, with a short preroll) to `ask`, which asks
 * the voice agent for a new module. The Sense session and its mic stay open for the whole ⚡ on; adding
 * a module changes its questions in place (`setQuestions`), never the session.
 */
import { Question, Sense, type Session, type Wave } from "@urun-sh/sense";
import { type Module, ModuleLibrary, questionKey, questionText } from "./module";

/** Sense on the realtime wire. */
export const SENSE_MODEL = "sense-latest:bf16";

/** Above this P(true) a condition holds. */
export const FIRE_P = 0.5;
/** A condition fires once it holds on this many waves in a row (about 160 ms). */
export const FIRE_WAVES = 2;
/** A fired condition re-arms only once its answer falls below this: Sense's answer hovers around FIRE_P for seconds after a request. */
export const RELEASE_P = 0.3;
/** The caller counts as done after this many consecutive waves of silence (about 480 ms). */
export const QUIET_WAVES = 6;
/** Mic audio kept for the escalation's replay: 30 s. */
export const RING_MS = 30_000;
/** The replay starts this long before the wave that first heard the caller's utterance. */
export const PREROLL_MS = 800;
/** 24 kHz mono PCM16. */
const BYTES_PER_MS = 48;

const SPEAKING = "user_speaking";

/** Opens Sense's session; the front door sets its questions. `base` is the hub's https:// origin. `sdk` is the client's Question class, which the controller passes on to {@link FrontDoor}. */
export function openSense(base: string, apiKey: string): { sense: Session; sdk: SenseSdk } {
	return { sense: new Sense({ apiKey, baseUrl: base.replace(/^http/, "ws"), model: SENSE_MODEL }).session(), sdk: { Question } };
}

/** The part of the Sense client the front door builds questions with. */
export interface SenseSdk {
	Question: typeof Question;
}

/** What the front door needs of a Sense session: {@link Session} is one. */
export interface SenseLane {
	attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<unknown>;
	run(): AsyncIterable<Wave>;
	setQuestions(questions: Question[]): void;
	close(): Promise<void>;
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
	/** The call's one Sense session; the front door owns it and sets its questions. */
	sense: SenseLane;
	/** The call's module library; the front door asks Sense its conditions and re-asks when it changes. */
	library: ModuleLibrary;
	/** A module (not the escalation) whose condition turned true. */
	fire(module: Module): void;
	/** The caller's task no module covered: the audio of the utterance, to be asked of the voice agent. */
	ask(audio: Uint8Array[]): void;
	log?: (line: string) => void;
}

export class FrontDoor {
	#o: FrontDoorOptions;
	#ring = new MicRing();
	/** Media time of the next mic chunk, from the first one Sense got. */
	#mediaMs = 0;
	/** Mic chunks Sense has not taken yet, and the wake for its pump. */
	#queue: Uint8Array[] = [];
	#wake: (() => void) | undefined;
	#closed = false;
	#ready = Promise.withResolvers<void>();
	/** The modules whose questions the session asks now; a wave older than the last change may lack some. */
	#asked = new Set<string>();
	/** Modules whose condition held on the last wave: they fire again only after a wave when it did not. */
	#up = new Set<string>();
	/** Consecutive waves each condition has held, until it fires. */
	#hits = new Map<string, number>();
	/** The utterance in progress: where it began, whether the escalation's condition held in it, whether a module covered it. */
	#utterance: { startMs: number; task: boolean; covered: boolean } | undefined;
	#quiet = 0;
	#sdk: SenseSdk;

	/** `sdk`: the Sense client's Question class, which the controller imports (see {@link openSense}). */
	constructor(o: FrontDoorOptions, sdk: SenseSdk) {
		this.#o = o;
		this.#sdk = sdk;
		this.refresh();
		void o.sense.attach({ audio: this.#chunks() });
		void this.#read();
	}

	/** Sets Sense's questions to the library's modules now (the library changed). */
	refresh(): void {
		const { Question } = this.#sdk;
		const modules = this.#o.library.list();
		this.#asked = new Set(modules.map(module => questionKey(module.name)));
		for (const name of this.#up) if (!this.#asked.has(name)) this.#up.delete(name);
		const questions = [
			new Question({ name: SPEAKING, kind: "noul", instructions: "Is a human speaking in this audio right now?", criteria: { true: "human speech", false: "silence or non-speech" } }),
			...modules.map(
				module =>
					new Question({
						name: questionKey(module.name),
						kind: "noul",
						instructions: questionText(module),
						criteria: { true: "the caller is asking for this right now", false: "silence, or anything else" },
					}),
			),
		];
		this.#o.sense.setQuestions(questions);
		this.#o.log?.(`[front door] armed: ${modules.map(module => module.name).join(", ")}`);
	}

	/** One chunk of the caller's 24 kHz PCM16 mic; the call's mic streams always (silence too). */
	hear(pcm: Uint8Array): void {
		this.#ring.push(this.#mediaMs, pcm);
		this.#mediaMs += pcm.length / BYTES_PER_MS;
		this.#queue.push(pcm);
		this.#wake?.();
	}

	/** A module written for the utterance in progress runs at once: its condition holding on the same speech must not run it again. */
	suppress(module: Module): void {
		this.#up.add(questionKey(module.name));
		if (this.#utterance) this.#utterance.covered = true;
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

	/** Resolves when Sense answered its first wave; the hub may queue the dial for a seat. */
	get ready(): Promise<void> {
		return this.#ready.promise;
	}

	#onWave(wave: Wave): void {
		this.#ready.resolve();
		const speaking = wave.has(SPEAKING) && wave.result(SPEAKING).p > FIRE_P;
		if (speaking) {
			this.#quiet = 0;
			this.#utterance ??= { startMs: wave.tMs, task: false, covered: false };
		} else this.#quiet += 1;
		for (const module of this.#o.library.list()) {
			const key = questionKey(module.name);
			// A wave asked before the questions last changed has no answer for a module added since.
			if (!this.#asked.has(key) || !wave.has(key)) continue;
			const p = wave.result(key).p;
			if (module.origin === "escalation") {
				// Level, not edge: any wave of the utterance that holds it marks the utterance as a task.
				if (p > FIRE_P && this.#utterance) this.#utterance.task = true;
				continue;
			}
			if (p < RELEASE_P) {
				this.#up.delete(key);
				this.#hits.delete(key);
				continue;
			}
			if (p <= FIRE_P || this.#up.has(key)) {
				this.#hits.delete(key);
				continue;
			}
			// Sense keeps answering true for seconds after a request: a condition that rises with nobody speaking is the last request's, not a new one.
			if (!this.#utterance) {
				this.#up.add(key);
				continue;
			}
			// A condition must hold on FIRE_WAVES waves in a row: a first word alone can look like another request.
			const hits = (this.#hits.get(key) ?? 0) + 1;
			this.#hits.set(key, hits);
			if (hits < FIRE_WAVES) continue;
			this.#hits.delete(key);
			this.#up.add(key);
			this.#utterance.covered = true;
			this.#o.log?.(`[front door] ${module.name} at ${wave.tMs} ms`);
			this.#o.fire(module);
		}
		const utterance = this.#utterance;
		if (utterance && !speaking && this.#quiet >= QUIET_WAVES) {
			this.#utterance = undefined;
			if (utterance.task && !utterance.covered) {
				const from = utterance.startMs - PREROLL_MS;
				this.#o.log?.(`[front door] escalate: the caller spoke from ${utterance.startMs} ms`);
				this.#o.ask(this.#ring.since(from));
			}
		}
	}
}
