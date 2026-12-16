/**
 * ⚡ Fast mode's front door: one Sense app of modules. A module is an arming condition (a yes/no
 * question Sense answers about the words the caller is saying right now) plus the program that does
 * the task (program.ts, run by executor.ts). The mic streams into the Sense session ⚡ on opened
 * (`@urun-sh/sense`) beside the call's voice-agent session; when a module's question says yes on
 * {@link STABLE_WAVES} waves in a row, its program runs at once, once an utterance. No model writes
 * anything on that path.
 *
 * Escalation is a module too: when the voice agent asks for backend work (a client delegation) and no
 * module fired for the utterance, the voice agent is asked, as a session-wide thinking line
 * ({@link moduleRequest}), to write a new module as text ({@link parseModule}). It joins the live Sense
 * app (`setQuestions`) and runs.
 */
import { Question, Sense, type Session, type Wave } from "@urun-sh/sense";
import { MAX_APPEND_CHARS } from "./protocol";

/** Sense on the realtime wire. */
export const SENSE_MODEL = "sense-latest:bf16";

/** A module fires once its question is above this P(true)... */
export const FIRE_P = 0.5;
/** ...on this many consecutive waves. */
export const STABLE_WAVES = 2;
/** Above this P(speaking) someone is speaking: a wave after a quiet one starts an utterance. */
export const SPEAKING_P = 0.5;

/** One module: when Sense fires it, and what runs. */
export interface Module {
	/** A snake_case name, unique in the app. */
	name: string;
	/** The yes/no question about the caller's words that fires it. */
	ask: string;
	/** The program executor.ts runs: `step(...)` lines and `done()`. */
	program: string;
}

/**
 * The escalation module's ask: the voice agent writes one module for `request`, as one session-wide
 * thinking line (at most {@link MAX_APPEND_CHARS}). Framed as a writing task it answers itself: as a
 * request to act, the voice agent hands it to the backend (`delegate`) instead.
 */
export function moduleRequest(request: string, screen: string): string {
	const head = [
		"[⚡ write a module] This is a writing task you answer yourself from this message: it needs no lookup, no action and no backend, so never call delegate. Someone else runs what you write. Your whole reply is ONE module in exactly this shape, nothing before or after it:",
		"```module",
		"name: <snake_case name>",
		'ask: <one yes/no question that is true when the caller asks for this again, e.g. "Is the caller asking to go to Hacker News?">',
		'step("<short name>", until="<one yes/no question about the screen once it worked>", do=lambda: <ONE action>)',
		"done()",
		"```",
		'Actions: browser.go("https://..."), dom.click("<role>", "<name or part of it>"), dom.fill("<role>", "<name>", "<text>"), keys.press("Enter"), keys.type("<text>"), dexter("<gesture on screen>") only for a drag or a control with no name below. A name matches the first control whose name contains it. One step per visible change.',
		"The screen now: ",
	].join("\n");
	const tail = `\nThe request to write the module for (not for you to do): "${request}"`;
	// The screen line gives way first: the request must reach the voice agent whole.
	return head + screen.slice(0, Math.max(0, MAX_APPEND_CHARS - head.length - tail.length)) + tail;
}

const MODULE_FENCE = /```module\n([\s\S]*?)\n```/;

/** {@link parseModule}: the module's closing fence has not arrived yet. */
export const NO_MODULE = "no ```module block";

/** The module in the voice agent's reply, {@link NO_MODULE} before its fence closes, or why it is not one. */
export function parseModule(reply: string): Module | string {
	const fenced = MODULE_FENCE.exec(reply);
	if (!fenced) return NO_MODULE;
	const lines = fenced[1].split("\n");
	const field = (key: string): string | undefined => {
		const line = lines.find(l => l.startsWith(`${key}:`));
		return line?.slice(key.length + 1).trim().replace(/^"(.*)"$/, "$1");
	};
	const name = field("name");
	const ask = field("ask");
	const program = lines.filter(l => !/^(name|ask|program):/.test(l)).join("\n").trim();
	if (!name || !/^[a-z][a-z0-9_]*$/.test(name)) return `bad module name ${JSON.stringify(name)}`;
	if (!ask) return "the module has no ask";
	if (!program.includes("step(")) return "the module has no step";
	return { name, ask, program: program.includes("done()") ? program : `${program}\ndone()` };
}

/**
 * Opens a Sense session for the front door; `base` is the hub's https:// origin. It asks only
 * `user_speaking` (worded as the live voice agent's, examples qwen-voice-sense `sense-questions.ts`)
 * until modules join it.
 */
export function openSense(base: string, apiKey: string): Session {
	const app = new Sense({ apiKey, baseUrl: base.replace(/^http/, "ws"), model: SENSE_MODEL });
	app.noul("user_speaking", {
		instructions: "Is a human speaking in this audio right now?",
		criteria: { true: "human speech", false: "silence or non-speech" },
	});
	return app.session();
}

/** What the front door needs of a Sense session: {@link Session} is one. */
export interface SenseLane {
	readonly questions: Question[];
	setQuestions(questions: Question[]): void;
	attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<unknown>;
	run(): AsyncIterable<Wave>;
	close(): Promise<void>;
}

export interface FrontDoorOptions {
	/** Sense's session from {@link openSense}; the front door owns it. */
	sense: SenseLane;
	/** A module fired: run its program. */
	fire: (module: Module) => void;
	log?: (line: string) => void;
}

export class FrontDoor {
	#o: FrontDoorOptions;
	#modules = new Map<string, Module>();
	/** Consecutive waves each module's question said yes. */
	#runs = new Map<string, number>();
	/** Modules that fired in the caller's current utterance: each fires once an utterance. */
	#fired = new Set<string>();
	/** The latest wave heard someone speaking. */
	#speaking = false;
	/** Mic chunks Sense has not taken yet, and the wake for its pump. */
	#queue: Uint8Array[] = [];
	#wake: (() => void) | undefined;
	#closed = false;
	/** When a module last fired (0: never). */
	firedAt = 0;

	constructor(o: FrontDoorOptions) {
		this.#o = o;
		void o.sense.attach({ audio: this.#chunks() });
		void this.#read();
	}

	/** The modules in the app, in the order they joined. */
	get modules(): Module[] {
		return [...this.#modules.values()];
	}

	/**
	 * Adds `module` to the live app (or replaces the one with its name); Sense asks its question from the next turn.
	 * It was written for the utterance just heard, which already ran it: it fires from the caller's next one.
	 */
	add(module: Module): void {
		this.#modules.set(module.name, module);
		this.#fired.add(module.name);
		const base = this.#o.sense.questions.filter(q => !this.#modules.has(q.name));
		const asks = this.modules.map(
			m => new Question({ name: m.name, kind: "noul", instructions: `${m.ask} Answer from the words the user is saying right now; while the user is silent, answer false.` }),
		);
		this.#o.sense.setQuestions([...base, ...asks]);
		this.#o.log?.(`[front door] module ${module.name} joined the app (${this.#modules.size} modules)`);
	}

	/** One chunk of the caller's 24 kHz PCM16 mic; the call's mic streams always (silence too). */
	hear(pcm: Uint8Array): void {
		this.#queue.push(pcm);
		this.#wake?.();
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
		const speaking = wave.has("user_speaking") && wave.result("user_speaking").p > SPEAKING_P;
		if (speaking && !this.#speaking) this.#fired.clear();
		this.#speaking = speaking;
		for (const module of this.#modules.values()) {
			if (!wave.has(module.name)) continue;
			const run = wave.result(module.name).p > FIRE_P ? (this.#runs.get(module.name) ?? 0) + 1 : 0;
			this.#runs.set(module.name, run);
			if (run < STABLE_WAVES || this.#fired.has(module.name)) continue;
			this.#fired.add(module.name);
			this.firedAt = Date.now();
			this.#o.log?.(`[front door] module ${module.name} fired at ${wave.tMs} ms`);
			this.#o.fire(module);
		}
	}
}
