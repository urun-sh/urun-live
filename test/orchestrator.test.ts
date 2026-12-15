// bun test test/orchestrator.test.ts: the Sense-first orchestrator over stub sessions.
import { describe, expect, it } from "bun:test";

import type { Act, ActResult } from "../src/act";
import { jsonObjects, Orchestrator, PREROLL_MS, type SenseSchema, WAIT, type Wire } from "../src/orchestrator";

class StubWire implements Wire {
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

const SCHEMA: SenseSchema = {
	goal: "email Jordan",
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
	const screen = new StubWire();
	const audio = new StubWire();
	const heard: Uint8Array[] = [];
	const told: { text: string; jpeg?: Uint8Array }[] = [];
	const acts: Act[] = [];
	const ends: string[] = [];
	const orchestrator = new Orchestrator({
		screen,
		audio,
		voice: { hear: pcm => heard.push(pcm), tell: (text, jpeg) => told.push({ text, jpeg }) },
		act: async (act: Act): Promise<ActResult> => {
			acts.push(act);
			return { ok: true, ms: 1 };
		},
		onEnd: how => ends.push(how),
	});
	return { screen, audio, heard, told, acts, ends, orchestrator };
}

const chunk = (tMs: number): Uint8Array => new Uint8Array([tMs % 256, (tMs >> 8) % 256]);
/** Lets a started step's act and its bookkeeping settle. */
const settle = (): Promise<void> => Bun.sleep(0);

describe("Sense-first orchestrator", () => {
	it("keeps the mic on its own Sense session and hands the utterance to the voice agent from the preroll", () => {
		const { screen, audio, heard, orchestrator } = setup();
		for (let t = 0; t < 3_000; t += 40) orchestrator.pushMic(t, chunk(t));
		expect(audio.of("input_audio_buffer.append")).toHaveLength(3_000 / 40);
		expect(audio.of("response.create")).toHaveLength(1);
		expect(screen.sent).toEqual([]);
		audio.decide("speaking", "true", 1_200);
		audio.decide("route", "voice_agent", 2_000);
		expect(heard).toHaveLength(0);
		audio.decide("route", "voice_agent", 2_040);
		const firstMs = 1_200 - PREROLL_MS;
		expect(heard).toHaveLength((3_000 - firstMs) / 40);
		expect(heard[0]).toEqual(chunk(firstMs));
		orchestrator.pushMic(3_000, chunk(3_000));
		expect(heard).toHaveLength((3_000 - firstMs) / 40 + 1);
	});

	it("gives every changed frame a fresh screen turn, and none to an unchanged one", () => {
		const { screen, orchestrator } = setup();
		orchestrator.pushFrame(new Uint8Array([1]));
		expect(screen.of("response.create")).toHaveLength(0);
		orchestrator.plannerText(JSON.stringify(SCHEMA));
		expect(screen.of("response.create")).toHaveLength(1);
		orchestrator.pushFrame(new Uint8Array([1]));
		expect(screen.of("response.cancel")).toHaveLength(0);
		orchestrator.pushFrame(new Uint8Array([2]));
		expect(screen.of("response.cancel")).toHaveLength(1);
		expect(screen.of("response.create")).toHaveLength(1);
		screen.receive({ type: "response.cancelled" });
		expect(screen.of("response.create")).toHaveLength(2);
		expect(screen.sent.filter(e => JSON.stringify(e).includes("input_audio"))).toEqual([]);
	});

	it("runs the action Sense picks once its state is stable, and not again on a wave about the old frame", async () => {
		const { screen, acts, orchestrator } = setup();
		orchestrator.plannerText(JSON.stringify(SCHEMA));
		orchestrator.pushFrame(new Uint8Array([1]));
		screen.decide("action", "compose", 100);
		screen.decide("state", "dom", 100);
		expect(acts).toHaveLength(0);
		screen.decide("state", "dom", 140);
		expect(acts).toEqual([{ kind: "click", target: { css: "#compose" } }]);
		await settle();
		screen.decide("state", "dom", 180);
		expect(acts).toHaveLength(1);
		orchestrator.pushFrame(new Uint8Array([2]));
		screen.decide("action", "to", 220);
		screen.decide("state", "keys", 220, 0.9);
		await settle();
		expect(acts[1]).toEqual({ kind: "type", text: "jordan@example.com" });
	});

	it("ends only when state=done and the done predicate holds", () => {
		const { screen, ends, orchestrator } = setup();
		orchestrator.plannerText(JSON.stringify(SCHEMA));
		orchestrator.pushFrame(new Uint8Array([1]));
		screen.decide("done", "false", 100);
		screen.decide("state", "done", 100, 0.95);
		expect(ends).toHaveLength(0);
		screen.decide("done", "true", 140);
		screen.decide("state", "done", 140, 0.95);
		expect(ends).toEqual(["done"]);
	});

	it("wakes the planner with the frame when the screen does not change after a step, and runs nothing until its next plan", async () => {
		const { screen, told, acts, orchestrator } = setup();
		orchestrator.plannerText(JSON.stringify(SCHEMA));
		orchestrator.pushFrame(new Uint8Array([1]));
		screen.decide("action", "compose", 100);
		screen.decide("state", "dom", 100, 0.9);
		await settle();
		expect(acts).toHaveLength(1);
		orchestrator.pushFrame(new Uint8Array([1]));
		expect(told).toHaveLength(0);
		orchestrator.pushFrame(new Uint8Array([1]));
		expect(told.at(-1)?.text).toContain("the screen did not change after the last action, 2 frames in a row");
		expect(told.at(-1)?.jpeg).toEqual(new Uint8Array([1]));
		screen.decide("state", "dom", 200, 0.9);
		expect(acts).toHaveLength(1);
	});

	it("reads plans from the planner's streamed reply text and sends a refused one back with why", () => {
		const { screen, told, orchestrator } = setup();
		orchestrator.plannerText(`Sure. ${JSON.stringify({ ...SCHEMA, actions: {} })}`);
		expect(screen.of("session.update")).toHaveLength(0);
		expect(told.at(-1)?.text).toContain("at least one action");

		const dexter = { ...SCHEMA, actions: { draw: { describe: "draw the box", dexter: "drag a rectangle" } } };
		orchestrator.plannerText(JSON.stringify(dexter));
		expect(told.at(-1)?.text).toContain("no Dexter");

		const next = { ...SCHEMA, subgoal: "send it", actions: { send: { describe: "click Send {now}", act: { kind: "click", target: { css: "#send" } } } } };
		const text = JSON.stringify(next);
		orchestrator.plannerText(text.slice(0, 40));
		orchestrator.plannerText(text.slice(40));
		const update = screen.of("session.update").at(-1) as { session: { instructions: string } };
		expect(JSON.parse(update.session.instructions).questions.action.criteria).toEqual({ send: "click Send {now}", [WAIT]: "no listed action fits this screen" });
	});
});

describe("jsonObjects", () => {
	it("finds whole objects around prose and keeps an unfinished one", () => {
		expect(jsonObjects('a {"x": "}"} b {"y": {"z": 1}} c {"w"')).toEqual({ objects: [{ x: "}" }, { y: { z: 1 } }], rest: '{"w"' });
	});
});
