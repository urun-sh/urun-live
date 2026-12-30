/**
 * ⚡ Fast mode's front door: Sense hears the caller. The mic streams into one Sense session
 * (`@urun-sh/sense`) beside the call's session, and into {@link MicRing}. Sense answers, many times a
 * second, whether someone is speaking (`user_speaking`), who the caller's words are for (`route`) and,
 * for each module, whether the caller is asking for it. Modules come first: a module is an arming
 * condition (a yes/no question about the words the caller is saying right now) plus the program that
 * does the task (program.ts, run by executor.ts); when its question says yes on {@link STABLE_WAVES}
 * waves in a row its program runs at once, once an utterance, and no model writes anything on that path.
 *
 * The planner is the fallback. While the call's session is the planner (`planning`), the planner hears
 * nothing until the route, stable, says the caller is talking to the agent ({@link TO_PLANNER}) and no
 * module took the utterance: the first intent, while the caller is still talking, never a turn's end.
 * Then the ring is replayed into the planner from {@link PREROLL_MS} before the utterance began (Sense's
 * routes land up to seconds after the words), and the live mic follows for as long as the front door is
 * open, so each later clause reaches the planner as it is said.
 *
 * Escalation is a module too: when the voice agent asks for backend work (a client delegation) and no
 * module fired for the utterance, the voice agent is asked, as a session-wide thinking line
 * ({@link moduleRequest}), to write a new module as text ({@link parseModule}). It joins the live Sense
 * app (`setQuestions`) and runs. When the voice agent writes none, the planner takes the request.
 */
import { Question, Sense, type Session, type Wave, type WireDialer } from "@urun-sh/sense";
import { MAX_APPEND_CHARS } from "./protocol";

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

/** A module fires once its question is above this P(true)... */
export const FIRE_P = 0.5;
/** ...on this many consecutive waves. */
export const STABLE_WAVES = 2;
/** Above this P(speaking) someone is speaking: a wave after a quiet one starts an utterance. */
export const SPEAKING_P = 0.5;

/** Mic audio kept for the replay: 30 s. */
export const RING_MS = 30_000;
/** The replay starts this long before the wave that first heard the caller's utterance. */
export const PREROLL_MS = 1_000;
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
 * Opens a Sense session for the front door; `base` is the hub's https:// origin. It asks `route` and
 * `user_speaking` (worded as the live voice agent's, examples qwen-voice-sense `sense-questions.ts`)
 * until modules join it. `voiceSession` is the call's session id, read at each dial.
 */
export function openSense(base: string, apiKey: string, voiceSession: () => string): Session {
	const app = new Sense({ apiKey, baseUrl: base.replace(/^http/, "ws"), model: SENSE_MODEL });
	app.choice("route", { instructions: "Who should handle what the user is saying now?", criteria: ROUTE_RULES });
	app.noul("user_speaking", {
		instructions: "Is a human speaking in this audio right now?",
		criteria: { true: "human speech", false: "silence or non-speech" },
	});
	const session = app.session();
	linkVoice(session, voiceSession);
	return session;
}

/**
 * Each dial names the call's voice session: the hub bills a Sense session that names a live voice session of the
 * same org nothing (hub docs/api.md). Only the hub's WebSocket relay reads the name, so a named dial takes that wire.
 * `wireFactory` is the SDK's dial hook, private in its types.
 */
function linkVoice(session: Session, voiceSession: () => string): void {
	const lane = session as unknown as { wireFactory: WireDialer };
	const dial = lane.wireFactory;
	lane.wireFactory = options => {
		const id = voiceSession();
		return dial(id ? { ...options, transport: "ws", wsUrl: `${options.wsUrl}&voice_session=${encodeURIComponent(id)}` } : options);
	};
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
	/** One chunk of mic audio for the planner: the replay of the routed utterance, then the live mic. */
	planner: (pcm: Uint8Array) => void;
	/** The call's session is the planner: unrouted utterances go to it. Off, the voice agent hears the mic itself. */
	planning?: boolean;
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
	#ring = new MicRing();
	#route = new Stable();
	/** Media time of the next mic chunk, from the first one Sense got. */
	#mediaMs = 0;
	/** Media time of the wave that first heard the caller's latest utterance (undefined before any). */
	#utteranceMs: number | undefined;
	/** The call's session is the planner: it hears the routed utterances no module took. */
	#planning: boolean;
	/** A module took the caller's current utterance. */
	#moduled = false;
	/** The planner hears the live mic, from the routed utterance until the front door closes. */
	#handed = false;
	/** Mic chunks Sense has not taken yet, and the wake for its pump. */
	#queue: Uint8Array[] = [];
	#wake: (() => void) | undefined;
	#closed = false;
	/** When a module last fired (0: never). */
	firedAt = 0;

	constructor(o: FrontDoorOptions) {
		this.#o = o;
		this.#planning = o.planning ?? false;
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
		this.#ring.push(this.#mediaMs, pcm);
		this.#mediaMs += pcm.length / BYTES_PER_MS;
		this.#queue.push(pcm);
		this.#wake?.();
		if (this.#handed) this.#o.planner(pcm);
	}

	/** The call's session became the planner: the caller's next utterance no module takes goes to it. */
	plan(): void {
		this.#planning = true;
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
		if (this.#handed) return;
		const speaking = wave.has("user_speaking") && wave.result("user_speaking").p > SPEAKING_P;
		if (speaking && !this.#speaking) {
			this.#fired.clear();
			this.#moduled = false;
			this.#utteranceMs = wave.tMs;
		}
		this.#speaking = speaking;
		for (const module of this.#modules.values()) {
			if (!wave.has(module.name)) continue;
			const run = wave.result(module.name).p > FIRE_P ? (this.#runs.get(module.name) ?? 0) + 1 : 0;
			this.#runs.set(module.name, run);
			if (run < STABLE_WAVES || this.#fired.has(module.name)) continue;
			this.#fired.add(module.name);
			this.#moduled = true;
			this.firedAt = Date.now();
			this.#o.log?.(`[front door] module ${module.name} fired at ${wave.tMs} ms`);
			this.#o.fire(module);
		}
		if (!this.#planning || !wave.has("route")) return;
		const route = this.#route.observe(String(wave.result("route").value));
		if (this.#moduled || route === undefined || !TO_PLANNER[route] || this.#utteranceMs === undefined) return;
		this.#handed = true;
		const from = this.#utteranceMs - PREROLL_MS;
		for (const pcm of this.#ring.since(from)) this.#o.planner(pcm);
		this.#o.log?.(`[front door] route ${route} at ${wave.tMs} ms: the planner hears the caller from ${from} ms on`);
	}
}
