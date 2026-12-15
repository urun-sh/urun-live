// bun test test/front-door.test.ts: Sense's front door over a stub Sense session.
import { describe, expect, it } from "bun:test";

import { FrontDoor, PREROLL_MS, SILENCE_MS, type Wire } from "../src/front-door";

class StubSense implements Wire {
	sent: Record<string, unknown>[] = [];
	#listener: (raw: string) => void = () => {};
	sendJson(obj: unknown): void {
		this.sent.push(obj as Record<string, unknown>);
	}
	onMessage(cb: (raw: string) => void): void {
		this.#listener = cb;
	}
	onClose(): void {}
	async close(): Promise<void> {}
	/** One raw `sense.decision` line, as QUIC delivers it. */
	route(choice: string, t_ms: number): void {
		this.#listener(JSON.stringify({ event: "sense.decision", id: "route", choice, confidence: 0.14, t_ms }));
	}
	receive(event: Record<string, unknown>): void {
		this.#listener(JSON.stringify(event));
	}
	of(type: string): Record<string, unknown>[] {
		return this.sent.filter(e => e.type === type);
	}
}

/** A call whose caller speaks over the `speech` windows of media time; every chunk is 40 ms of 24 kHz PCM16 whose first sample names its time. */
function setup(speech: [number, number][]) {
	const sense = new StubSense();
	const heard: Uint8Array[] = [];
	const door = new FrontDoor({ sense, planner: pcm => heard.push(pcm) });
	const at = (tMs: number): Uint8Array => {
		const pcm = new Uint8Array(1_920);
		const view = new DataView(pcm.buffer);
		if (speech.some(([from, to]) => tMs >= from && tMs < to)) for (let i = 0; i < 960; i++) view.setInt16(i * 2, 1_000, true);
		view.setInt16(0, tMs, true);
		return pcm;
	};
	const play = (from: number, to: number): void => {
		for (let t = from; t < to; t += 40) door.hear(at(t));
	};
	return { sense, heard, play, at };
}

describe("Sense's front door", () => {
	it("keeps the mic on Sense, then replays the routed utterance to the planner from the preroll and streams the rest", () => {
		const { sense, heard, play, at } = setup([[1_200, 4_000]]);
		play(0, 3_000);
		expect(sense.of("input_audio_buffer.append")).toHaveLength(3_000 / 40);
		expect(sense.of("input_audio_buffer.commit")).toHaveLength(1);
		expect(sense.of("response.create")).toHaveLength(1);
		sense.route("keys", 2_000);
		expect(heard).toHaveLength(0);
		sense.route("keys", 2_080);
		const firstMs = 1_200 - PREROLL_MS;
		expect(heard).toHaveLength((3_000 - firstMs) / 40);
		expect(heard[0]).toEqual(at(firstMs));
		play(3_000, 3_040);
		expect(heard.at(-1)).toEqual(at(3_000));
	});

	it("never hands the planner a turn Sense hears as not for the agent", () => {
		const { sense, heard, play } = setup([[400, 3_000]]);
		play(0, 2_000);
		for (const t of [800, 880, 960]) sense.route("blocked", t);
		for (const t of [1_040, 1_120]) sense.route("self", t);
		play(2_000, 3_000);
		expect(heard).toHaveLength(0);
	});

	it("hands the mic back to Sense alone once the caller has paused, and replays the next utterance afresh", () => {
		const { sense, heard, play, at } = setup([
			[0, 2_000],
			[4_600, 6_000],
		]);
		play(0, 1_000);
		sense.route("voice_agent", 400);
		sense.route("voice_agent", 480);
		const replayed = heard.length;
		play(1_000, 4_000);
		const lastVoiced = 1_960;
		expect(heard).toHaveLength(replayed + (lastVoiced + SILENCE_MS - 1_000) / 40 + 1);
		const handedBack = heard.length;
		play(4_000, 5_000);
		expect(heard).toHaveLength(handedBack);
		sense.route("dom", 4_800);
		sense.route("dom", 4_880);
		expect(heard[handedBack]).toEqual(at(4_600 - PREROLL_MS));
	});

	it("replays an utterance Sense routes only after the caller stopped, and never replays it twice", () => {
		// Measured on live Sense: "drag the report file into the trash" routed 1.7 s after the speech ended.
		const { sense, heard, play, at } = setup([[1_000, 3_480]]);
		play(0, 5_200);
		sense.route("dexter", 5_200);
		sense.route("dexter", 5_280);
		expect(heard[0]).toEqual(at(1_000 - PREROLL_MS));
		expect(heard).toHaveLength(5_200 / 40);
		play(5_200, 8_000);
		expect(heard).toHaveLength(5_200 / 40 + 1);
		for (const t of [8_000, 8_080, 8_160]) sense.route("dexter", t);
		expect(heard).toHaveLength(5_200 / 40 + 1);
	});

	it("reads decisions out of WebSocket text deltas, and opens a new decision turn once Sense ends one", () => {
		const { sense, heard, play, at } = setup([]);
		play(0, 400);
		expect(sense.of("response.create")).toHaveLength(1);
		sense.receive({ type: "response.done" });
		play(400, 440);
		expect(sense.of("response.create")).toHaveLength(2);
		const line = (t_ms: number): string => JSON.stringify({ event: "sense.decision", id: "route", choice: "voice_agent", confidence: 0.14, t_ms });
		sense.receive({ type: "response.output_text.delta", delta: `${line(320)}\n${line(400).slice(0, 20)}` });
		expect(heard).toHaveLength(0);
		sense.receive({ type: "response.output_text.delta", delta: `${line(400).slice(20)}\n` });
		expect(heard[0]).toEqual(at(0));
	});
});
