// bun test test/orchestrator.test.ts: the Sense-first orchestrator over stub sessions.
import { describe, expect, it } from "bun:test";

import type { Act, ActResult } from "../src/act";
import { Orchestrator, PREROLL_MS, type SenseSchema, WAIT, type Wire } from "../src/orchestrator";

class StubWire implements Wire {
	sent: Record<string, unknown>[] = [];
	#listener: (raw: string) => void = () => {};
	#waiters: { match: (event: Record<string, unknown>) => boolean; resolve: () => void }[] = [];
	sendJson(obj: unknown): void {
		const event = obj as Record<string, unknown>;
		this.sent.push(event);
		for (const waiter of this.#waiters.filter(w => w.match(event))) {
			this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
			waiter.resolve();
		}
	}
	/** Resolves on the next sent event that matches. */
	next(match: (event: Record<string, unknown>) => boolean): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#waiters.push({ match, resolve });
		return promise;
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

const SCHEMA: SenseSchema = {
	subgoal: "open the draft to Jordan",
	done_rule: "a compose window addressed to Jordan is open",
	states: {
		working: "the page is loading",
		done: "the compose window is open",
		dom: "the Compose button is visible",
		dexter: "never",
		keys: "a To field is focused and empty",
		voice_agent: "the screen did not change after the last action twice",
		blocked: "a login page is shown",
	},
	actions: {
		compose: { describe: "click Compose", act: { kind: "click", target: { css: "#compose" } } },
		to: { describe: "type Jordan's address", act: { kind: "type", text: "jordan@example.com" } },
	},
	reasons: { stuck: "the click did nothing", login: "a login is needed" },
};

function setup() {
	const sense = new StubWire();
	const voice = new StubWire();
	const acts: Act[] = [];
	const ends: string[] = [];
	const orchestrator = new Orchestrator({
		goal: "email Jordan",
		schema: SCHEMA,
		sense,
		voice,
		act: async (act: Act): Promise<ActResult> => {
			acts.push(act);
			return { ok: true, ms: 1 };
		},
		dexter: async () => {},
		onEnd: how => ends.push(how),
	});
	return { sense, voice, acts, ends, orchestrator };
}

const chunk = (tMs: number): Uint8Array => new Uint8Array([tMs % 256, (tMs >> 8) % 256]);

describe("Sense-first orchestrator", () => {
	it("hands the utterance to the voice agent from the preroll before speech began, then the live mic", () => {
		const { sense, voice, orchestrator } = setup();
		for (let t = 0; t < 3_000; t += 40) orchestrator.pushMic(t, chunk(t));
		sense.decide("speaking", "true", 1_200);
		sense.decide("route", "voice_agent", 2_000);
		expect(voice.of("input_audio_buffer.append")).toHaveLength(0);
		sense.decide("route", "voice_agent", 2_040);
		const replayed = voice.of("input_audio_buffer.append");
		const firstMs = 1_200 - PREROLL_MS;
		expect(replayed).toHaveLength((3_000 - firstMs) / 40);
		expect(replayed[0].audio).toBe(Buffer.from(chunk(firstMs)).toString("base64"));
		orchestrator.pushMic(3_000, chunk(3_000));
		expect(voice.of("input_audio_buffer.append")).toHaveLength(replayed.length + 1);
	});

	it("runs the action Sense picks once its state is stable, and not again on a wave about the old frame", async () => {
		const { sense, acts, orchestrator } = setup();
		const reported = (): Promise<void> => sense.next(e => JSON.stringify(e).includes("Steps so far"));
		orchestrator.pushFrame(new Uint8Array([1]));
		sense.decide("action", "compose", 100);
		sense.decide("state", "dom", 100);
		expect(acts).toHaveLength(0);
		let stepped = reported();
		sense.decide("state", "dom", 140);
		expect(acts).toEqual([{ kind: "click", target: { css: "#compose" } }]);
		await stepped;
		sense.decide("state", "dom", 180);
		expect(acts).toHaveLength(1);
		orchestrator.pushFrame(new Uint8Array([2]));
		sense.decide("action", "to", 220);
		stepped = reported();
		sense.decide("state", "keys", 220, 0.9);
		await stepped;
		expect(acts[1]).toEqual({ kind: "type", text: "jordan@example.com" });
	});

	it("ends only when state=done and the done predicate holds", () => {
		const { sense, ends, orchestrator } = setup();
		orchestrator.pushFrame(new Uint8Array([1]));
		sense.decide("done", "false", 100);
		sense.decide("state", "done", 100, 0.95);
		expect(ends).toHaveLength(0);
		sense.decide("done", "true", 140);
		sense.decide("state", "done", 140, 0.95);
		expect(ends).toEqual(["done"]);
	});

	it("hands back to the voice agent itself when the screen does not change after a step", async () => {
		const { sense, voice, acts, orchestrator } = setup();
		const stepped = sense.next(e => JSON.stringify(e).includes("Steps so far"));
		orchestrator.pushFrame(new Uint8Array([1]));
		sense.decide("action", "compose", 100);
		sense.decide("state", "dom", 100, 0.9);
		await stepped;
		expect(acts).toHaveLength(1);
		orchestrator.pushFrame(new Uint8Array([1]));
		expect(voice.of("conversation.item.create")).toHaveLength(0);
		orchestrator.pushFrame(new Uint8Array([1]));
		const woken = voice.of("conversation.item.create").map(e => JSON.stringify(e));
		expect(woken.some(e => e.includes("the screen did not change after the last action, 2 frames in a row"))).toBe(true);
		// Woken, the loop waits for the new plan: Sense's waves run nothing meanwhile.
		sense.decide("state", "dom", 200, 0.9);
		expect(acts).toHaveLength(1);
	});

	it("wakes the voice agent with the picked reason and takes its new schema", () => {
		const { sense, voice, orchestrator } = setup();
		orchestrator.pushFrame(new Uint8Array([7]));
		sense.decide("reason", "stuck", 100);
		sense.decide("state", "voice_agent", 100, 0.9);
		const woken = voice.of("conversation.item.create").map(e => JSON.stringify(e));
		expect(woken.some(e => e.includes("the click did nothing"))).toBe(true);
		expect(woken.some(e => e.includes("input_image"))).toBe(true);

		const asked = sense.of("session.update").length;
		voice.receive({ type: "response.function_call_arguments.done", name: "set_sense_schema", call_id: "c1", arguments: JSON.stringify({ ...SCHEMA, actions: {} }) });
		expect(sense.of("session.update")).toHaveLength(asked);
		expect(JSON.stringify(voice.sent.at(-1))).toContain("at least one action");

		const next = { ...SCHEMA, subgoal: "send it", actions: { send: { describe: "click Send", act: { kind: "click", target: { css: "#send" } } } } };
		voice.receive({ type: "response.function_call_arguments.done", name: "set_sense_schema", call_id: "c2", arguments: JSON.stringify(next) });
		const update = sense.of("session.update").at(-1) as { session: { instructions: string } };
		expect(JSON.parse(update.session.instructions).questions.action.criteria).toEqual({ send: "click Send", [WAIT]: "no listed action fits this screen" });
	});
});
