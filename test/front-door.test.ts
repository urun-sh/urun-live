// bun test test/front-door.test.ts: ⚡ fast mode's front door over a stub Sense session: modules first, the planner for the rest.
import { describe, expect, it } from "bun:test";
import { Question, Result, Wave } from "@urun-sh/sense";

import { FrontDoor, type Module, moduleRequest, NO_MODULE, parseModule, PREROLL_MS, type SenseLane, STABLE_WAVES } from "../src/front-door";
import { MAX_APPEND_CHARS } from "../src/protocol";

class StubSense implements SenseLane {
	/** The mic chunks the front door streamed to Sense. */
	audio: Uint8Array[] = [];
	questions: Question[] = [new Question({ name: "user_speaking", kind: "noul", instructions: "Is a human speaking in this audio right now?" })];
	#waves: Wave[] = [];
	#wake: (() => void) | undefined;

	setQuestions(questions: Question[]): void {
		this.questions = questions;
	}

	async attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<void> {
		for await (const pcm of sources.audio) this.audio.push(pcm);
	}

	async *run(): AsyncGenerator<Wave> {
		for (;;) {
			const wave = this.#waves.shift();
			if (wave) yield wave;
			else
				await new Promise<void>(resolve => {
					this.#wake = resolve;
				});
		}
	}

	async close(): Promise<void> {}

	/**
	 * One wave: P(speaking), each named question's P(true), and the route when given, at `tMs` of media time;
	 * then a turn of the event loop for the front door to read it.
	 */
	async wave(speaking: number, answers: Record<string, number> = {}, at: { route?: string; tMs?: number } = {}): Promise<void> {
		const noul = (id: string, p: number): Result =>
			new Result({ id, kind: "noul", waveId: 0, value: p > 0.5, p, confidence: 1, distribution: { true: p, false: 1 - p }, top: String(p > 0.5) });
		const results: Record<string, Result> = { user_speaking: noul("user_speaking", speaking) };
		for (const [name, p] of Object.entries(answers)) results[name] = noul(name, p);
		if (at.route !== undefined) {
			results.route = new Result({ id: "route", kind: "choice", waveId: 0, value: at.route, p: 0.9, confidence: 0.9, distribution: { [at.route]: 0.9 }, top: at.route });
		}
		this.#waves.push(new Wave(0, at.tMs ?? 0, results));
		this.#wake?.();
		await Bun.sleep(0);
	}
}

const HN: Module = { name: "open_hn", ask: "Is the caller asking to go to Hacker News?", program: 'step("go", until="Is Hacker News shown?", do=lambda: browser.go("news.ycombinator.com"))\ndone()' };

function setup(planning = false) {
	const sense = new StubSense();
	const fired: string[] = [];
	const heard: Uint8Array[] = [];
	const door = new FrontDoor({ sense, fire: module => fired.push(module.name), planner: pcm => heard.push(pcm), planning });
	return { sense, door, fired, heard };
}

/** A call's mic: every chunk is 40 ms of 24 kHz PCM16 whose first sample names its media time. */
function mic(door: FrontDoor) {
	const at = (tMs: number): Uint8Array => {
		const pcm = new Uint8Array(1_920);
		new DataView(pcm.buffer).setInt16(0, tMs, true);
		return pcm;
	};
	const play = (from: number, to: number): void => {
		for (let t = from; t < to; t += 40) door.hear(at(t));
	};
	return { at, play };
}

describe("FrontDoor", () => {
	it("streams the mic to Sense", async () => {
		const { sense, door } = setup();
		door.hear(new Uint8Array([1]));
		door.hear(new Uint8Array([2]));
		await Bun.sleep(0);
		expect(sense.audio.map(pcm => pcm[0])).toEqual([1, 2]);
	});

	it("adds a module's question to the live Sense session, keeping user_speaking", () => {
		const { sense, door } = setup();
		door.add(HN);
		expect(sense.questions.map(q => q.name)).toEqual(["user_speaking", "open_hn"]);
		door.add({ ...HN, ask: "Does the caller want Hacker News?" });
		expect(sense.questions.map(q => q.name)).toEqual(["user_speaking", "open_hn"]);
		expect(sense.questions[1].instructions).toStartWith("Does the caller want Hacker News?");
		expect(door.modules).toHaveLength(1);
	});

	it("fires a module on stable yes waves, once an utterance, and again in the next one", async () => {
		const { sense, door, fired } = setup();
		// The caller is speaking the request the module is written for; that utterance already ran it.
		await sense.wave(0.9);
		door.add(HN);
		await sense.wave(0.9, { open_hn: 0.9 });
		await sense.wave(0.9, { open_hn: 0.9 });
		expect(fired).toEqual([]);
		await sense.wave(0.1, { open_hn: 0.1 });
		// A new utterance: one yes wave is not enough.
		await sense.wave(0.9, { open_hn: 0.9 });
		expect(fired).toEqual([]);
		for (let i = 1; i < STABLE_WAVES; i++) await sense.wave(0.9, { open_hn: 0.9 });
		expect(fired).toEqual(["open_hn"]);
		expect(door.firedAt).toBeGreaterThan(0);
		// Still the same utterance: it does not fire twice.
		await sense.wave(0.9, { open_hn: 0.9 });
		await sense.wave(0.9, { open_hn: 0.9 });
		expect(fired).toEqual(["open_hn"]);
		// Silence, then speech: a new utterance arms it again.
		await sense.wave(0.1, { open_hn: 0.1 });
		await sense.wave(0.9, { open_hn: 0.9 });
		await sense.wave(0.9, { open_hn: 0.9 });
		expect(fired).toEqual(["open_hn", "open_hn"]);
	});

	it("never fires on a yes that does not hold, or on a wave that did not ask the question", async () => {
		const { sense, door, fired } = setup();
		door.add(HN);
		await sense.wave(0.1);
		await sense.wave(0.9, { open_hn: 0.9 });
		await sense.wave(0.9, { open_hn: 0.2 });
		await sense.wave(0.9, { open_hn: 0.9 });
		await sense.wave(0.9);
		expect(fired).toEqual([]);
	});
});

describe("parseModule", () => {
	const reply = (body: string) => `\`\`\`module\n${body}\n\`\`\``;

	it("reads a module, and appends done() to a program without one", () => {
		expect(parseModule(`Sure.\n${reply(`name: open_hn\nask: "Is the caller asking to go to Hacker News?"\n${HN.program}`)}`)).toEqual(HN);
		expect(parseModule(reply('name: open_hn\nask: Go?\nstep("go", until="Shown?", do=lambda: keys.press("Enter"))'))).toMatchObject({ program: 'step("go", until="Shown?", do=lambda: keys.press("Enter"))\ndone()' });
	});

	it("is NO_MODULE until the fence closes", () => {
		expect(parseModule("```module\nname: open_hn\nask: Go?\n")).toBe(NO_MODULE);
		expect(parseModule("One moment.")).toBe(NO_MODULE);
	});

	it("says why a module is not one", () => {
		expect(parseModule(reply('name: Open HN\nask: Go?\nstep("a", until="A?", do=None)'))).toStartWith("bad module name");
		expect(parseModule(reply('name: open_hn\nstep("a", until="A?", do=None)'))).toBe("the module has no ask");
		expect(parseModule(reply("name: open_hn\nask: Go?\ndone()"))).toBe("the module has no step");
	});
});

describe("moduleRequest", () => {
	it("asks for one module and ends with the request", () => {
		const ask = moduleRequest("open Hacker News", "https://example.com/ — Example; links and buttons: More");
		expect(ask).toStartWith("[⚡ write a module]");
		expect(ask).toContain("```module");
		expect(ask).toContain("The screen now: https://example.com/");
		expect(ask).toEndWith('"open Hacker News"');
	});

	it("fits one thinking line, cutting the screen and never the request", () => {
		const request = "open the third story on Hacker News and read me its comments";
		const ask = moduleRequest(request, "x".repeat(MAX_APPEND_CHARS));
		expect(ask.length).toBeLessThanOrEqual(MAX_APPEND_CHARS);
		expect(ask).toEndWith(`"${request}"`);
	});
});

describe("FrontDoor and the planner", () => {
	it("streams the mic to Sense alone, then replays the routed utterance to the planner from the preroll and streams the rest", async () => {
		const { sense, door, heard } = setup(true);
		const { play, at } = mic(door);
		play(0, 3_000);
		await sense.wave(0.9, {}, { tMs: 1_280, route: "self" });
		await sense.wave(0.9, {}, { tMs: 2_000, route: "keys" });
		expect(sense.audio).toHaveLength(3_000 / 40);
		expect(heard).toHaveLength(0);
		await sense.wave(0.9, {}, { tMs: 2_080, route: "keys" });
		const firstMs = 1_280 - PREROLL_MS;
		expect(heard).toHaveLength((3_000 - firstMs) / 40);
		expect(heard[0]).toEqual(at(firstMs));
		play(3_000, 3_040);
		expect(heard.at(-1)).toEqual(at(3_000));
	});

	it("never hands the planner a turn Sense hears as not for the agent", async () => {
		const { sense, door, heard } = setup(true);
		const { play } = mic(door);
		play(0, 2_000);
		await sense.wave(0.9, {}, { tMs: 400, route: "self" });
		for (const tMs of [800, 880, 960]) await sense.wave(0.9, {}, { tMs, route: "blocked" });
		for (const tMs of [1_040, 1_120]) await sense.wave(0.1, {}, { tMs, route: "self" });
		play(2_000, 3_000);
		expect(heard).toHaveLength(0);
	});

	it("once Sense routes an utterance, the planner hears the live mic for good: through pauses and later utterances, never a second replay", async () => {
		const { sense, door, heard } = setup(true);
		const { play } = mic(door);
		play(0, 1_000);
		await sense.wave(0.9, {}, { tMs: 40, route: "self" });
		await sense.wave(0.9, {}, { tMs: 400, route: "voice_agent" });
		await sense.wave(0.9, {}, { tMs: 480, route: "voice_agent" });
		play(1_000, 2_400);
		await sense.wave(0.1, {}, { tMs: 1_600, route: "self" });
		play(2_400, 4_000);
		await sense.wave(0.9, {}, { tMs: 2_400, route: "self" });
		await sense.wave(0.9, {}, { tMs: 2_800, route: "dom" });
		await sense.wave(0.9, {}, { tMs: 2_880, route: "dom" });
		expect(heard).toHaveLength(4_000 / 40);
	});

	it("replays an utterance Sense routes only after it ended, then streams the live mic without replaying it twice", async () => {
		// Measured on live Sense: "drag the report file into the trash" routed 1.7 s after the speech ended.
		const { sense, door, heard } = setup(true);
		const { play, at } = mic(door);
		play(0, 5_200);
		await sense.wave(0.9, {}, { tMs: 1_040, route: "self" });
		await sense.wave(0.1, {}, { tMs: 3_800, route: "self" });
		await sense.wave(0.1, {}, { tMs: 5_200, route: "dexter" });
		await sense.wave(0.1, {}, { tMs: 5_280, route: "dexter" });
		expect(heard[0]).toEqual(at(1_040 - PREROLL_MS));
		expect(heard).toHaveLength((5_200 - 40) / 40);
		play(5_200, 8_000);
		for (const tMs of [8_000, 8_080, 8_160]) await sense.wave(0.1, {}, { tMs, route: "dexter" });
		expect(heard).toHaveLength((8_000 - 40) / 40);
	});

	it("a module takes its utterance: the planner hears nothing of it, and the next utterance no module takes goes to the planner", async () => {
		const { sense, door, fired, heard } = setup(true);
		const { play } = mic(door);
		door.add(HN);
		play(0, 2_000);
		await sense.wave(0.9, { open_hn: 0.9 }, { tMs: 400, route: "voice_agent" });
		await sense.wave(0.9, { open_hn: 0.9 }, { tMs: 480, route: "voice_agent" });
		await sense.wave(0.9, { open_hn: 0.9 }, { tMs: 560, route: "voice_agent" });
		expect(fired).toEqual(["open_hn"]);
		expect(heard).toHaveLength(0);
		// The caller pauses, then asks for something no module does: the planner is the fallback.
		await sense.wave(0.1, { open_hn: 0.1 }, { tMs: 1_000, route: "self" });
		await sense.wave(0.9, { open_hn: 0.1 }, { tMs: 1_400, route: "voice_agent" });
		await sense.wave(0.9, { open_hn: 0.1 }, { tMs: 1_480, route: "voice_agent" });
		expect(fired).toEqual(["open_hn"]);
		expect(heard.length).toBeGreaterThan(0);
	});

	it("on the voice agent the route is ignored until the call moves to the planner (plan)", async () => {
		const { sense, door, heard } = setup();
		const { play } = mic(door);
		play(0, 1_000);
		await sense.wave(0.9, {}, { tMs: 40, route: "self" });
		await sense.wave(0.9, {}, { tMs: 400, route: "voice_agent" });
		await sense.wave(0.9, {}, { tMs: 480, route: "voice_agent" });
		expect(heard).toHaveLength(0);
		door.plan();
		await sense.wave(0.1, {}, { tMs: 900, route: "self" });
		await sense.wave(0.9, {}, { tMs: 1_400, route: "dom" });
		await sense.wave(0.9, {}, { tMs: 1_480, route: "dom" });
		expect(heard.length).toBeGreaterThan(0);
	});
});
