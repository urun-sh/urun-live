// bun test test/front-door.test.ts: Sense's front door over a stub Sense session.
import { describe, expect, it } from "bun:test";

import { FrontDoor, PREROLL_MS, TAIL_MS, type Wire } from "../src/front-door";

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
	decide(id: string, choice: string, t_ms: number, confidence = 0.6): void {
		this.#listener(JSON.stringify({ event: "sense.decision", id, choice, confidence, t_ms }));
	}
	receive(event: Record<string, unknown>): void {
		this.#listener(JSON.stringify(event));
	}
	of(type: string): Record<string, unknown>[] {
		return this.sent.filter(e => e.type === type);
	}
}

/** 40 ms of 24 kHz PCM16 whose first two bytes name its media time. */
const chunk = (tMs: number): Uint8Array => {
	const pcm = new Uint8Array(1_920);
	pcm[0] = tMs % 256;
	pcm[1] = (tMs >> 8) % 256;
	return pcm;
};

function setup() {
	const sense = new StubSense();
	const heard: Uint8Array[] = [];
	const door = new FrontDoor({ sense, planner: pcm => heard.push(pcm) });
	const play = (from: number, to: number): void => {
		for (let t = from; t < to; t += 40) door.hear(chunk(t));
	};
	return { sense, heard, play };
}

describe("Sense's front door", () => {
	it("keeps the mic on Sense, then replays the routed utterance to the planner from the preroll and streams the rest", () => {
		const { sense, heard, play } = setup();
		play(0, 3_000);
		expect(sense.of("input_audio_buffer.append")).toHaveLength(3_000 / 40);
		expect(sense.of("input_audio_buffer.commit")).toHaveLength(1);
		expect(sense.of("response.create")).toHaveLength(1);
		sense.decide("speaking", "true", 1_200);
		sense.decide("route", "keys", 2_000);
		expect(heard).toHaveLength(0);
		sense.decide("route", "keys", 2_080);
		const firstMs = 1_200 - PREROLL_MS;
		expect(heard).toHaveLength((3_000 - firstMs) / 40);
		expect(heard[0]).toEqual(chunk(firstMs));
		play(3_000, 3_040);
		expect(heard.at(-1)).toEqual(chunk(3_000));
	});

	it("never hands the planner a turn Sense hears as not for the agent", () => {
		const { sense, heard, play } = setup();
		play(0, 2_000);
		sense.decide("speaking", "true", 400);
		for (const t of [800, 880, 960]) sense.decide("route", "blocked", t);
		for (const t of [1_040, 1_120]) sense.decide("route", "self", t);
		play(2_000, 3_000);
		expect(heard).toHaveLength(0);
	});

	it("hands the mic back to Sense alone a tail after the caller stops, and replays the next turn afresh", () => {
		const { sense, heard, play } = setup();
		play(0, 2_000);
		sense.decide("speaking", "true", 0);
		sense.decide("route", "voice_agent", 400, 0.9);
		const replayed = heard.length;
		sense.decide("speaking", "false", 2_000, 0.9);
		play(2_000, 4_000);
		expect(heard).toHaveLength(replayed + (2_000 + TAIL_MS - 2_000) / 40 + 1);
		const handedBack = heard.length;
		play(4_000, 5_000);
		expect(heard).toHaveLength(handedBack);
		sense.decide("speaking", "true", 4_600);
		sense.decide("route", "dom", 4_800, 0.9);
		expect(heard[handedBack]).toEqual(chunk(4_600 - PREROLL_MS));
	});

	it("reads decisions out of WebSocket text deltas, and opens a new decision turn once Sense ends one", () => {
		const { sense, heard, play } = setup();
		play(0, 400);
		expect(sense.of("response.create")).toHaveLength(1);
		sense.receive({ type: "response.done" });
		play(400, 440);
		expect(sense.of("response.create")).toHaveLength(2);
		const line = JSON.stringify({ event: "sense.decision", id: "route", choice: "voice_agent", confidence: 0.9, t_ms: 400 });
		sense.receive({ type: "response.output_text.delta", delta: line.slice(0, 20) });
		expect(heard).toHaveLength(0);
		sense.receive({ type: "response.output_text.delta", delta: `${line.slice(20)}\n` });
		expect(heard[0]).toEqual(chunk(0));
	});
});
