// bun test test/front-door.test.ts: Sense's front door over a stub Sense session.
import { describe, expect, it } from "bun:test";
import { Result, Wave } from "@urun-sh/sense";

import { FrontDoor, PREROLL_MS, type SenseLane } from "../src/front-door";

/** One wave's answers; unset ones read as a caller who is silent and routed nowhere. */
type Answers = { route?: string; speaking?: number; eou?: number; mid?: number; complete?: number };

class StubSense implements SenseLane {
	/** The mic chunks the front door streamed to Sense. */
	audio: Uint8Array[] = [];
	#waves: Wave[] = [];
	#wake: (() => void) | undefined;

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

	/** One wave at `tMs` of media time, then a turn of the event loop for the front door to read it. */
	async wave(tMs: number, a: Answers): Promise<void> {
		const noul = (id: string, p: number): Result =>
			new Result({ id, kind: "noul", waveId: 0, value: p > 0.5, p, confidence: 1, distribution: { true: p, false: 1 - p }, top: String(p > 0.5) });
		const route = a.route ?? "self";
		this.#waves.push(
			new Wave(0, tMs, {
				route: new Result({ id: "route", kind: "choice", waveId: 0, value: route, p: 0.9, confidence: 0.9, distribution: { [route]: 0.9 }, top: route }),
				user_speaking: noul("user_speaking", a.speaking ?? 0.1),
				eou_prob: noul("eou_prob", a.eou ?? 0.1),
				mid_sentence_pause: noul("mid_sentence_pause", a.mid ?? 0.1),
				thought_complete: noul("thought_complete", a.complete ?? 0.9),
			}),
		);
		this.#wake?.();
		await Bun.sleep(0);
	}
}

/** Sense's answer once the caller's turn has ended, by the live voice agent's rule. */
const ENDED: Answers = { speaking: 0.1, eou: 0.9, mid: 0.1, complete: 0.9 };

/** A call's mic: every chunk is 40 ms of 24 kHz PCM16 whose first sample names its media time. */
function setup() {
	const sense = new StubSense();
	const heard: Uint8Array[] = [];
	const door = new FrontDoor({ sense, planner: pcm => heard.push(pcm) });
	const at = (tMs: number): Uint8Array => {
		const pcm = new Uint8Array(1_920);
		new DataView(pcm.buffer).setInt16(0, tMs, true);
		return pcm;
	};
	const play = (from: number, to: number): void => {
		for (let t = from; t < to; t += 40) door.hear(at(t));
	};
	return { sense, heard, play, at };
}

describe("Sense's front door", () => {
	it("streams the mic to Sense alone, then replays the routed utterance to the planner from the preroll and streams the rest", async () => {
		const { sense, heard, play, at } = setup();
		play(0, 3_000);
		await sense.wave(1_280, { speaking: 0.9 });
		await sense.wave(2_000, { speaking: 0.9, route: "keys" });
		expect(sense.audio).toHaveLength(3_000 / 40);
		expect(heard).toHaveLength(0);
		await sense.wave(2_080, { speaking: 0.9, route: "keys" });
		const firstMs = 1_280 - PREROLL_MS;
		expect(heard).toHaveLength((3_000 - firstMs) / 40);
		expect(heard[0]).toEqual(at(firstMs));
		play(3_000, 3_040);
		expect(heard.at(-1)).toEqual(at(3_000));
	});

	it("never hands the planner a turn Sense hears as not for the agent", async () => {
		const { sense, heard, play } = setup();
		play(0, 2_000);
		await sense.wave(400, { speaking: 0.9 });
		for (const t of [800, 880, 960]) await sense.wave(t, { speaking: 0.9, route: "blocked" });
		for (const t of [1_040, 1_120]) await sense.wave(t, { route: "self" });
		play(2_000, 3_000);
		expect(heard).toHaveLength(0);
	});

	it("keeps the planner on the mic through the pause after Sense ends the turn, then gives the next utterance to Sense", async () => {
		const { sense, heard, play, at } = setup();
		play(0, 1_000);
		await sense.wave(40, { speaking: 0.9 });
		await sense.wave(400, { speaking: 0.9, route: "voice_agent" });
		await sense.wave(480, { speaking: 0.9, route: "voice_agent" });
		play(1_000, 4_000);
		await sense.wave(2_400, ENDED);
		// The planner's own ASR ends its turn on the pause: it hears it whole.
		expect(heard).toHaveLength(4_000 / 40);
		await sense.wave(4_040, { speaking: 0.9 });
		const handedBack = heard.length;
		play(4_000, 5_000);
		expect(heard).toHaveLength(handedBack);
		await sense.wave(4_800, { speaking: 0.9, route: "dom" });
		await sense.wave(4_880, { speaking: 0.9, route: "dom" });
		expect(heard[handedBack]).toEqual(at(4_040 - PREROLL_MS));
	});

	it("hears a pause mid-sentence as the same utterance: one replay, and the planner keeps the mic", async () => {
		const { sense, heard, play } = setup();
		play(0, 1_000);
		await sense.wave(40, { speaking: 0.9 });
		await sense.wave(400, { speaking: 0.9, route: "voice_agent" });
		await sense.wave(480, { speaking: 0.9, route: "voice_agent" });
		play(1_000, 2_000);
		await sense.wave(1_600, { speaking: 0.1, eou: 0.9, mid: 0.8, complete: 0.2 });
		await sense.wave(2_000, { speaking: 0.9, route: "voice_agent" });
		await sense.wave(2_080, { speaking: 0.9, route: "voice_agent" });
		play(2_000, 3_000);
		expect(heard).toHaveLength(3_000 / 40);
	});

	it("replays an utterance Sense routes only after its turn ended, and never replays it twice", async () => {
		// Measured on live Sense: "drag the report file into the trash" routed 1.7 s after the speech ended.
		const { sense, heard, play, at } = setup();
		play(0, 5_200);
		await sense.wave(1_040, { speaking: 0.9 });
		await sense.wave(3_800, ENDED);
		await sense.wave(5_200, { route: "dexter" });
		await sense.wave(5_280, { route: "dexter" });
		expect(heard[0]).toEqual(at(1_040 - PREROLL_MS));
		expect(heard).toHaveLength((5_200 - 40) / 40);
		play(5_200, 8_000);
		for (const t of [8_000, 8_080, 8_160]) await sense.wave(t, { route: "dexter" });
		expect(heard).toHaveLength((8_000 - 40) / 40);
	});
});
