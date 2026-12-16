// bun test test/front-door.test.ts: Sense's front door over a stub Sense session.
import { describe, expect, it } from "bun:test";

import { FrontDoor, PREROLL_MS, QUIET_WAVES, type SenseLane, type SenseSdk } from "../src/front-door";
import { type Module, ModuleLibrary, questionKey } from "../src/module";

/** One wave's answers: P(true) per question; an unset one reads as silence and a condition that does not hold. */
type Answers = Record<string, number>;

class StubSense implements SenseLane {
	/** The mic chunks the front door streamed to Sense. */
	audio: Uint8Array[] = [];
	/** The names of every question set, in order. */
	questionSets: string[][] = [];
	#waves: { tMs: number; has: (id: string) => boolean; result: (id: string) => { p: number } }[] = [];
	#wake: (() => void) | undefined;

	async attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<void> {
		for await (const pcm of sources.audio) this.audio.push(pcm);
	}

	async *run(): AsyncGenerator<never> {
		for (;;) {
			const wave = this.#waves.shift();
			if (wave) yield wave as never;
			else
				await new Promise<void>(resolve => {
					this.#wake = resolve;
				});
		}
	}

	setQuestions(questions: { name: string }[]): void {
		this.questionSets.push(questions.map(question => question.name));
	}

	async close(): Promise<void> {}

	/** One wave at `tMs` of media time, then a turn of the event loop for the front door to read it. */
	async wave(tMs: number, answers: Answers, times = 2): Promise<void> {
		for (let i = 0; i < times; i++) this.#waves.push({ tMs, has: () => true, result: id => ({ p: answers[id] ?? 0 }) });
		this.#wake?.();
		await Bun.sleep(0);
	}
}

const sdk = { Question: class { constructor(options: object) { Object.assign(this, options); } } } as unknown as SenseSdk;

/** A call's mic: every chunk is 40 ms of 24 kHz PCM16 whose first sample names its media time. */
function setup() {
	const sense = new StubSense();
	const fired: Module[] = [];
	const asked: Uint8Array[][] = [];
	let changes = 0;
	const library = new ModuleLibrary(() => {
		changes += 1;
		door.refresh();
	});
	const door = new FrontDoor({ sense, library, fire: module => fired.push(module), ask: audio => asked.push(audio) }, sdk);
	const at = (tMs: number): Uint8Array => {
		const pcm = new Uint8Array(1_920);
		new DataView(pcm.buffer).setInt16(0, tMs, true);
		return pcm;
	};
	const play = (from: number, to: number): void => {
		for (let t = from; t < to; t += 40) door.hear(at(t));
	};
	return { sense, fired, asked, play, at, library, changes: () => changes };
}

const SCROLL = questionKey("scroll_down");
const ESCALATE = questionKey("escalate");
const SPEAKING = "user_speaking";

/** Silent waves from `from` for `QUIET_WAVES` of them: the caller is done. */
async function quiet(sense: StubSense, from: number): Promise<number> {
	let t = from;
	for (let i = 0; i < QUIET_WAVES; i++, t += 80) await sense.wave(t, {});
	return t;
}

describe("Sense's front door", () => {
	it("sets one question for the speaker and one per module, and streams the mic to Sense", async () => {
		const { sense, play } = setup();
		expect(sense.questionSets).toHaveLength(1);
		expect(sense.questionSets[0]).toEqual([SPEAKING, "m_scroll_down", "m_scroll_up", "m_go_back", "m_escalate"]);
		play(0, 400);
		await Bun.sleep(0);
		expect(sense.audio).toHaveLength(10);
	});

	it("needs a condition to hold on FIRE_WAVES waves in a row: one wave above FIRE_P does not fire", async () => {
		const { sense, fired } = setup();
		await sense.wave(0, { [SPEAKING]: 0.9, [SCROLL]: 0.9 }, 1);
		await sense.wave(80, { [SPEAKING]: 0.9 }, 1);
		await sense.wave(160, { [SPEAKING]: 0.9, [SCROLL]: 0.9 }, 1);
		expect(fired).toHaveLength(0);
		await sense.wave(240, { [SPEAKING]: 0.9, [SCROLL]: 0.9 }, 1);
		expect(fired.map(module => module.name)).toEqual(["scroll_down"]);
	});

	it("fires a module once on its rising edge, and again only after its condition dropped", async () => {
		const { sense, fired } = setup();
		await sense.wave(0, { [SPEAKING]: 0.9, [SCROLL]: 0.9 });
		await sense.wave(80, { [SPEAKING]: 0.9, [SCROLL]: 0.9 });
		expect(fired.map(module => module.name)).toEqual(["scroll_down"]);
		await sense.wave(160, { [SPEAKING]: 0.9 });
		await sense.wave(240, { [SPEAKING]: 0.9, [SCROLL]: 0.9 });
		expect(fired.map(module => module.name)).toEqual(["scroll_down", "scroll_down"]);
	});

	it("never fires the escalation itself, and a module that covers the request keeps the voice agent out of it", async () => {
		const { sense, fired, asked, play } = setup();
		play(0, 2_000);
		await sense.wave(400, { [SPEAKING]: 0.9, [ESCALATE]: 0.9, [SCROLL]: 0.9 });
		await quiet(sense, 480);
		expect(fired.map(module => module.name)).toEqual(["scroll_down"]);
		expect(asked).toHaveLength(0);
	});

	it("replays an uncovered task to `ask` from the preroll once the caller has been quiet for QUIET_WAVES", async () => {
		const { sense, fired, asked, play, at } = setup();
		play(0, 3_000);
		await sense.wave(1_280, { [SPEAKING]: 0.9 });
		await sense.wave(1_360, { [SPEAKING]: 0.9, [ESCALATE]: 0.9 });
		expect(asked).toHaveLength(0);
		const end = await quiet(sense, 1_440);
		expect(end).toBeGreaterThan(1_440);
		expect(fired).toHaveLength(0);
		expect(asked).toHaveLength(1);
		const first = 1_280 - PREROLL_MS;
		expect(asked[0]).toHaveLength((3_000 - first) / 40);
		expect(asked[0]?.[0]).toEqual(at(first));
		// One escalation per utterance.
		await quiet(sense, end);
		expect(asked).toHaveLength(1);
	});

	it("does not escalate chatter: speech with no task in it", async () => {
		const { sense, asked, play } = setup();
		play(0, 2_000);
		await sense.wave(400, { [SPEAKING]: 0.9 });
		await quiet(sense, 480);
		expect(asked).toHaveLength(0);
	});

	it("re-asks Sense's questions in place when a module joins the library, and arms it", async () => {
		const { sense, fired, library } = setup();
		library.add({ name: "press_enter", when: "are they asking to press enter?", code: "await press('Enter')", origin: "written" });
		expect(sense.questionSets).toHaveLength(2);
		expect(sense.questionSets[1]?.slice(-2)).toEqual(["m_escalate", "m_press_enter"]);
		await sense.wave(0, { [SPEAKING]: 0.9, m_press_enter: 0.9 });
		expect(fired.map(module => module.name)).toEqual(["press_enter"]);
	});
});
