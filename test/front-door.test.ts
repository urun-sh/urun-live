// bun test test/front-door.test.ts: Sense's front door of modules, over a stub Sense session, the real
// module library (with the built-ins) and the real executor on a recording screen.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Question, Result, Wave } from "@urun-sh/sense";

import { Executor } from "../src/executor";
import { BUILTINS, FrontDoor, NOTCH_PX, type SenseLane } from "../src/front-door";
import { questionKey } from "../src/module";
import type { StepAction } from "../src/program";
import { SkillStore } from "../src/skill-store";
import { SkillLibrary } from "../src/skills";

class StubSense implements SenseLane {
	/** The mic chunks the front door streamed to Sense. */
	audio: Uint8Array[] = [];
	/** Each question set the front door gave the session, as question names; the last one is asked now. */
	asked: string[][] = [];
	#questions: Question[] = [];
	#waves: Wave[] = [];
	#wake: (() => void) | undefined;

	async attach(sources: { audio: AsyncIterable<Uint8Array> }): Promise<void> {
		for await (const pcm of sources.audio) this.audio.push(pcm);
	}

	setQuestions(questions: Question[]): void {
		this.#questions = questions;
		this.asked.push(questions.map(question => question.name));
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

	/** One wave answering the questions now asked: `answers` by module name (a choice's option, or a noul's p); the rest answer "none" or 0.1. */
	async wave(tMs: number, answers: Record<string, string | number>): Promise<void> {
		const results: Record<string, Result> = {};
		for (const question of this.#questions) {
			const id = question.name;
			const answer = answers[id.slice(questionKey("").length)];
			if (question.kind === "choice") {
				const top = typeof answer === "string" ? answer : "none";
				results[id] = new Result({ id, kind: "choice", waveId: 0, value: top, p: 0.9, confidence: 0.9, distribution: { [top]: 0.9 }, top });
			} else {
				const p = typeof answer === "number" ? answer : 0.1;
				results[id] = new Result({ id, kind: "noul", waveId: 0, value: p > 0.5, p, confidence: 1, distribution: { true: p, false: 1 - p }, top: String(p > 0.5) });
			}
		}
		this.#waves.push(new Wave(0, tMs, results));
		this.#wake?.();
		// The front door reads the wave, then the executor runs what it fed.
		for (let i = 0; i < 5; i++) await Bun.sleep(0);
	}
}

let dir: string;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "front-door-test-"));
});

afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
	const sense = new StubSense();
	const library = new SkillLibrary(new SkillStore(path.join(dir, "skills")), { builtins: BUILTINS });
	const acted: StepAction[] = [];
	const instant = new Executor({
		surface: () => ({ run: async action => void acted.push(action), check: async () => undefined }),
		sense: async () => {
			throw new Error("an instant command is not checked");
		},
		wake: text => {
			throw new Error(text);
		},
		onDone: () => {},
		skills: () => library.begin({}),
	});
	const heard: Uint8Array[] = [];
	const door = new FrontDoor({ sense, modules: library, context: () => ({}), pointer: () => ({ x: 300, y: 200 }), fire: source => instant.feed(source), planner: pcm => heard.push(pcm) });
	return { sense, door, acted, heard };
}

describe("Sense's front door of modules", () => {
	it("streams every mic chunk to Sense and the planner as it arrives", async () => {
		const { sense, door, heard } = setup();
		const chunks = [new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])];
		for (const pcm of chunks) door.hear(pcm);
		await Bun.sleep(0);
		expect(heard).toEqual(chunks);
		expect(sense.audio).toEqual(chunks);
	});

	it("asks Sense the built-ins that arm always, and scrolls at the pointer the wave Sense hears it, with no check", async () => {
		const { sense, acted } = setup();
		expect(sense.asked).toEqual([["click", "scroll", "tab", "zoom"].map(questionKey)]);
		await sense.wave(80, { scroll: "down" });
		expect(acted).toEqual([{ kind: "pointer.scroll", x: 300, y: 200, dy: 3 * NOTCH_PX }]);
	});

	it("fires a module once per rising edge: not again while Sense keeps hearing it, again after a wave that does not", async () => {
		const { sense, acted } = setup();
		await sense.wave(80, { zoom: "in" });
		await sense.wave(160, { zoom: "in" });
		expect(acted).toEqual([{ kind: "keys.press", key: "Control+=" }]);
		await sense.wave(240, {});
		await sense.wave(320, { zoom: "out" });
		expect(acted.at(-1)).toEqual({ kind: "keys.press", key: "Control+-" });
	});

	it("arms again and a little more once a scroll ran, and they repeat it, a little more at half the size", async () => {
		const { sense, acted } = setup();
		await sense.wave(80, { scroll: "up" });
		await sense.wave(160, {});
		expect(sense.asked.at(-1)).toContain(questionKey("again"));
		expect(sense.asked.at(-1)).toContain(questionKey("little_more"));
		await sense.wave(240, { again: 0.9 });
		await sense.wave(320, {});
		await sense.wave(400, { little_more: 0.9 });
		expect(acted.map(action => (action.kind === "pointer.scroll" ? action.dy : action.kind))).toEqual([-3 * NOTCH_PX, -3 * NOTCH_PX, (-3 * NOTCH_PX) / 2]);
	});

	it("does not ask a little more after a tab switch, which it cannot halve", async () => {
		const { sense } = setup();
		await sense.wave(80, { tab: "next" });
		await sense.wave(160, {});
		expect(sense.asked.at(-1)).toContain(questionKey("again"));
		expect(sense.asked.at(-1)).not.toContain(questionKey("little_more"));
	});
});
