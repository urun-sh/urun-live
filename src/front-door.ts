/**
 * ⚡ Fast mode's front door: one Sense app made of modules (module.ts). The caller's mic streams, frame
 * by frame as it arrives, to the planner and to one Sense session whose questions are exactly the armed
 * modules' ones. Each wave the module registry arms what the screen ({@link ArmContext}) and what ran
 * lately make likely, and the session's questions change only when that set does. A module fires on
 * the first wave its answer fires after one that did not ({@link fires}), and its call goes straight to
 * the instant executor (`callSource(name, args)`): no planner call. The planner hears everything and
 * holds (`<wait>`) on what a module does (program.ts); what no module does, it programs, and the
 * finished program becomes a module (skills.ts) that Sense fires the next time.
 *
 * The built-ins ({@link BUILTINS}) are the instant commands, after freefall's `instant.py`: scroll,
 * tab, zoom, click, "again" and "a little more". A module whose params name `x` and `y` acts where the
 * pointer is; "again" and "a little more" repeat the last call the front door fed.
 */
import { Question, Sense, type Session, type Wave } from "@urun-sh/sense";
import { type ArmContext, callSource, callStatement, fires, type Module, type ModuleDef, type ModuleParam, type ModuleRegistry, type ParamValue, questionKey } from "./module";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./screen";

/** Sense on the realtime wire. */
export const SENSE_MODEL = "sense-latest:bf16";

/** Sense asks at most this many module questions a wave. */
export const ARMED_MAX = 8;

/** One wheel notch on the published frame: 3 lines of 40 px (freefall's instant.py). */
export const NOTCH_PX = 120;
/** "Scroll down" is three notches; "page down" is this much of the frame. */
const SCROLL_PX = 3 * NOTCH_PX;
const PAGE_PX = Math.round(0.85 * SCREEN_HEIGHT);
/** "A little more" scrolls half the last scroll, at least one 40 px line. */
const LINE_PX = 40;

const AT_POINTER: ModuleParam[] = [
	{ name: "x", type: "number", default: SCREEN_WIDTH / 2 },
	{ name: "y", type: "number", default: SCREEN_HEIGHT / 2 },
];

/** "Again" and "a little more" repeat the last call; their own bodies never run. */
const REPEATS: Record<string, true> = { again: true, little_more: true };

/** The front door's own modules: the instant commands. */
export const BUILTINS: ModuleDef[] = [
	{
		name: "scroll",
		description: "Scroll the shown screen up or down: a few lines, a little, or a page.",
		params: [...AT_POINTER, { name: "dy", type: "number", default: SCROLL_PX }],
		body: ["step(\"scroll\", do=lambda: pointer.scroll({{x}}, {{y}}, {{dy}}))"],
		question: {
			kind: "choice",
			instructions: "Right now, in the words the user is saying, are they asking to scroll the screen, and which way? While the user is silent, answer none.",
			criteria: {
				down: "scroll down",
				up: "scroll up",
				down_little: "scroll down a little or a bit",
				up_little: "scroll up a little or a bit",
				page_down: "a page down, page down, the next page",
				page_up: "a page up, page up, the previous page",
				none: "silence, or anything else",
			},
			fires: { down: { dy: SCROLL_PX }, up: { dy: -SCROLL_PX }, down_little: { dy: NOTCH_PX }, up_little: { dy: -NOTCH_PX }, page_down: { dy: PAGE_PX }, page_up: { dy: -PAGE_PX } },
		},
		arm: { always: true },
		origin: "builtin",
		createdMs: 0,
	},
	{
		name: "tab",
		description: "Switch to the next or the previous browser tab.",
		params: [{ name: "key", type: "string", default: "Control+Tab" }],
		body: ["step(\"tab\", do=lambda: keys.press({{key}}))"],
		question: {
			kind: "choice",
			instructions: "Right now, in the words the user is saying, are they asking to switch browser tabs, and which way? While the user is silent, answer none.",
			criteria: { next: "the next tab, switch tab", previous: "the previous tab, the tab before", none: "silence, or anything else" },
			fires: { next: { key: "Control+Tab" }, previous: { key: "Control+Shift+Tab" } },
		},
		arm: { always: true },
		origin: "builtin",
		createdMs: 0,
	},
	{
		name: "zoom",
		description: "Zoom the page in or out.",
		params: [{ name: "key", type: "string", default: "Control+=" }],
		body: ["step(\"zoom\", do=lambda: keys.press({{key}}))"],
		question: {
			kind: "choice",
			instructions: "Right now, in the words the user is saying, are they asking to zoom, and which way? While the user is silent, answer none.",
			criteria: { in: "zoom in, bigger, enlarge", out: "zoom out, smaller", none: "silence, or anything else" },
			fires: { in: { key: "Control+=" }, out: { key: "Control+-" } },
		},
		arm: { always: true },
		origin: "builtin",
		createdMs: 0,
	},
	{
		name: "click",
		description: "Click where the pointer is.",
		params: AT_POINTER,
		body: ["step(\"click\", do=lambda: pointer.click({{x}}, {{y}}))"],
		question: {
			kind: "noul",
			instructions: "Right now, in the words the user is saying, are they asking just to click, here or on what the pointer is on? While the user is silent, answer false.",
			criteria: { true: "just 'click', 'click here', 'click that' or 'click it'", false: "silence, or anything else, including clicking a named button, link or item" },
		},
		arm: { always: true },
		origin: "builtin",
		createdMs: 0,
	},
	{
		name: "again",
		description: "Do the last instant command again.",
		params: [],
		body: ['answer("Again.")'],
		question: {
			kind: "noul",
			instructions: "Right now, in the words the user is saying, are they asking to do the same thing again? While the user is silent, answer false.",
			criteria: { true: "'again', 'one more time', 'keep going', 'more'", false: "silence, or anything else, including 'a little more'" },
		},
		arm: { after: ["scroll", "tab", "zoom", "click"] },
		origin: "builtin",
		createdMs: 0,
	},
	{
		name: "little_more",
		description: "Scroll or zoom a little more, the way the last one went.",
		params: [],
		body: ['answer("A little more.")'],
		question: {
			kind: "noul",
			instructions: "Right now, in the words the user is saying, are they asking for a little more of the same? While the user is silent, answer false.",
			criteria: { true: "'a little more', 'a bit more', 'just a little further'", false: "silence, or anything else" },
		},
		arm: { after: ["scroll", "zoom"] },
		origin: "builtin",
		createdMs: 0,
	},
];

/** Opens Sense's session; the front door sets its questions. `base` is the hub's https:// origin. */
export function openSense(base: string, apiKey: string): Session {
	return new Sense({ apiKey, baseUrl: base.replace(/^http/, "ws"), model: SENSE_MODEL }).session();
}

/** What the front door needs of a Sense session: {@link Session} is one. */
export interface SenseLane {
	attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<unknown>;
	run(): AsyncIterable<Wave>;
	setQuestions(questions: Question[]): void;
	close(): Promise<void>;
}

export interface FrontDoorOptions {
	/** Sense's session; the front door owns it and sets its questions. */
	sense: SenseLane;
	/** The modules: {@link BUILTINS} and the stored ones (skills.ts's SkillLibrary). */
	modules: Pick<ModuleRegistry, "armed">;
	/** What is on the shown screen now, for arming. */
	context(): ArmContext;
	/** Where the pointer is on the shown screen, in frame pixels. */
	pointer(): { x: number; y: number };
	/** Runs a fired module's call: the instant executor's `feed`. */
	fire(source: string): void;
	/** Every mic chunk, as it arrives: the planner hears the caller live. */
	planner(pcm: Uint8Array): void;
	log?(line: string): void;
}

/** One call the front door fed. */
interface Call {
	name: string;
	args: Record<string, ParamValue>;
}

export class FrontDoor {
	#o: FrontDoorOptions;
	/** Mic chunks Sense has not taken yet, and the wake for its pump. */
	#queue: Uint8Array[] = [];
	#wake: (() => void) | undefined;
	#closed = false;
	/** The modules whose questions the session asks, and their names joined (what changed is checked by it). */
	#armed: Module[] = [];
	#armedKey = "";
	/** Modules whose answer fired on the last wave: they fire again only after a wave that did not. */
	#up = new Set<string>();
	/** The last call fed that "again" and "a little more" repeat. */
	#last: Call | undefined;

	constructor(o: FrontDoorOptions) {
		this.#o = o;
		this.#arm();
		void o.sense.attach({ audio: this.#chunks() });
		void this.#read();
	}

	/** One chunk of the caller's 24 kHz PCM16 mic, to Sense and the planner at once; the call's mic streams always (silence too). */
	hear(pcm: Uint8Array): void {
		this.#queue.push(pcm);
		this.#wake?.();
		this.#o.planner(pcm);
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

	/** Arms the modules worth asking now; the session's questions change only when the set does, not its order. */
	#arm(): void {
		const armed = this.#o.modules.armed(this.#o.context(), ARMED_MAX).sort((a, b) => a.name.localeCompare(b.name));
		const key = armed.map(module => module.name).join(",");
		if (key === this.#armedKey) return;
		this.#armed = armed;
		this.#armedKey = key;
		// A module armed again later fires on its first firing wave, not after one that did not.
		for (const name of this.#up) if (!armed.some(module => module.name === name)) this.#up.delete(name);
		this.#o.sense.setQuestions(
			armed.flatMap(module => (module.question ? [new Question({ name: questionKey(module.name), kind: module.question.kind, instructions: module.question.instructions, criteria: module.question.criteria })] : [])),
		);
		this.#o.log?.(`[front door] armed: ${key || "nothing"}`);
	}

	#onWave(wave: Wave): void {
		for (const module of this.#armed) {
			const key = questionKey(module.name);
			// A wave asked before the questions last changed has no answer for a module armed since.
			if (!module.question || !wave.has(key)) continue;
			const result = wave.result(key);
			const args = fires(module.question, { value: result.value, p: result.p, top: result.top });
			if (args === undefined) {
				this.#up.delete(module.name);
				continue;
			}
			if (this.#up.has(module.name)) continue;
			this.#up.add(module.name);
			this.#fire(module, args, wave.tMs);
		}
		this.#arm();
	}

	#fire(module: Module, args: Record<string, ParamValue>, tMs: number): void {
		let call: Call | undefined;
		if (!REPEATS[module.name]) {
			const at = module.params.some(param => param.name === "x") && module.params.some(param => param.name === "y") ? this.#o.pointer() : {};
			call = { name: module.name, args: { ...at, ...args } };
			this.#last = call;
		} else if (module.name === "again") call = this.#last;
		else if (this.#last) {
			const dy = this.#last.args.dy;
			call = typeof dy === "number" ? { name: this.#last.name, args: { ...this.#last.args, dy: Math.sign(dy) * Math.max(LINE_PX, Math.round(Math.abs(dy) / 2)) } } : this.#last;
		}
		if (!call) {
			this.#o.log?.(`[front door] ${module.name} at ${tMs} ms: nothing to repeat`);
			return;
		}
		this.#o.log?.(`[front door] ${module.name} at ${tMs} ms: ${callStatement(call.name, call.args)}`);
		this.#o.fire(callSource(call.name, call.args));
	}
}
