// bun test ./test/fast.test.ts: the fast pilot's wire (fast.ts) against a stand-in realtime session.
import { afterEach, describe, expect, it } from "bun:test";

import { type Act, addressUrl, parseKeys, Pilot, type PilotHandlers, type StepTiming } from "../src/fast";

type Frame = Record<string, unknown>;

/** A realtime endpoint that records what the client sends and lets the test speak for the model. */
function realtime() {
	const frames: Frame[] = [];
	const waiting: { match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }[] = [];
	let socket: { send(data: string): void } | undefined;
	const server = Bun.serve({
		port: 0,
		fetch(request, srv) {
			return srv.upgrade(request) ? undefined : new Response("no", { status: 400 });
		},
		websocket: {
			open(ws) {
				socket = ws;
				ws.send(JSON.stringify({ type: "session.created" }));
			},
			message(_ws, data) {
				const frame = JSON.parse(String(data)) as Frame;
				const at = waiting.findIndex(wait => wait.match(frame));
				if (at >= 0) waiting.splice(at, 1)[0].resolve(frame);
				else frames.push(frame);
			},
		},
	});
	return {
		origin: `http://localhost:${server.port}`,
		emit: (event: Frame) => socket?.send(JSON.stringify(event)),
		next(match: (frame: Frame) => boolean): Promise<Frame> {
			const at = frames.findIndex(match);
			if (at >= 0) return Promise.resolve(frames.splice(at, 1)[0]);
			const pending = Promise.withResolvers<Frame>();
			waiting.push({ match, resolve: pending.resolve });
			return pending.promise;
		},
		stop: () => server.stop(true),
	};
}

const ofType = (type: string) => (frame: Frame) => frame.type === type;
const isImage = (frame: Frame) => frame.type === "conversation.item.create" && (frame.item as Frame).type === "message";
const isOutput = (frame: Frame) => frame.type === "conversation.item.create" && (frame.item as Frame).type === "function_call_output";

describe("Pilot", () => {
	let stop: (() => void) | undefined;
	let pilot: Pilot | undefined;
	afterEach(() => {
		pilot?.close();
		stop?.();
	});

	async function start(overrides: Partial<PilotHandlers> = {}) {
		const server = realtime();
		stop = server.stop;
		const acts: Act[] = [];
		const steps: StepTiming[] = [];
		let screen = "SCREEN1";
		const handlers: PilotHandlers = {
			act: async act => {
				acts.push(act);
				screen = "SCREEN2";
				return { ok: true, ms: 1 };
			},
			overlay: async () => ({ ok: true }),
			escalate: async () => ({ result: "done" }),
			frame: async () => screen,
			onReply: () => {},
			onStep: timing => steps.push(timing),
			onClose: () => {},
			...overrides,
		};
		const connecting = Pilot.connect(server.origin, "key", "s2s", handlers);
		const update = await server.next(ofType("session.update"));
		server.emit({ type: "session.updated" });
		pilot = await connecting;
		return { server, update, acts, steps };
	}

	it("asks for a text-only pilot session with the contract tools", async () => {
		const { update } = await start();
		const session = update.session as Frame;
		expect(session.output_modalities).toEqual(["text"]);
		expect(session.audio).toBeUndefined();
		expect(session.x_urun).toEqual({ pilot: true });
		expect((session.tools as Frame[]).map(tool => tool.name)).toEqual(["act", "overlay", "escalate"]);
	});

	it("runs an act call, sends the screen it left, then the call's output with its timing", async () => {
		const { server, acts, steps } = await start();
		const first = await server.next(isImage);
		expect(JSON.stringify(first)).toContain("data:image/jpeg;base64,SCREEN1");
		server.emit({ type: "response.function_call_arguments.done", call_id: "c1", name: "act", arguments: JSON.stringify({ kind: "click", x: 10, y: 20 }) });
		const after = await server.next(isImage);
		expect(JSON.stringify(after)).toContain("SCREEN2");
		const output = await server.next(isOutput);
		expect((output.item as Frame).call_id).toBe("c1");
		expect(JSON.parse((output.item as Frame).output as string)).toEqual({ ok: true, ms: 1 });
		expect(acts).toEqual([{ kind: "click", x: 10, y: 20 }]);
		expect(steps).toHaveLength(1);
		expect(steps[0].ok).toBe(true);
		expect(steps[0].screenToActionMs).toBeGreaterThanOrEqual(steps[0].execMs);
	});

	it("refuses steps while the user holds the screen, and tells the session", async () => {
		const { server, acts } = await start();
		pilot?.preempt();
		expect(typeof (await server.next(ofType("user_preempt"))).at).toBe("number");
		server.emit({ type: "response.function_call_arguments.done", call_id: "c2", name: "act", arguments: JSON.stringify({ kind: "key", keys: "Enter" }) });
		const output = await server.next(isOutput);
		expect(JSON.parse((output.item as Frame).output as string).ok).toBe(false);
		expect(acts).toEqual([]);
		pilot?.resume();
		server.emit({ type: "response.function_call_arguments.done", call_id: "c3", name: "act", arguments: JSON.stringify({ kind: "key", keys: "Enter" }) });
		await server.next(isOutput);
		expect(acts).toHaveLength(1);
	});

	it("hands the turn's closing words to onReply", async () => {
		const reply = Promise.withResolvers<string>();
		const { server } = await start({ onReply: reply.resolve });
		server.emit({ type: "response.output_text.delta", delta: "Opened the " });
		server.emit({ type: "response.output_text.delta", delta: "top story." });
		server.emit({ type: "response.done" });
		expect(await reply.promise).toBe("Opened the top story.");
	});
});

describe("parseKeys", () => {
	it("parses chords and sequences", () => {
		const chords = parseKeys("ctrl+l Enter");
		if (typeof chords === "string") throw new Error(chords);
		expect(chords.map(chord => [chord.mods, chord.key, chord.text])).toEqual([
			[2, "l", undefined],
			[0, "Enter", "\r"],
		]);
		const shifted = parseKeys("shift+a");
		if (typeof shifted === "string") throw new Error(shifted);
		expect([shifted[0].key, shifted[0].text, shifted[0].code]).toEqual(["A", "A", "KeyA"]);
	});

	it("names what it cannot press", () => {
		expect(parseKeys("hyper+x")).toBe('unknown modifier "hyper"');
		expect(parseKeys("ctrl+Nope")).toBe('unknown key "Nope"');
	});
});

describe("addressUrl", () => {
	it("opens addresses and searches the rest", () => {
		expect(addressUrl("news.ycombinator.com")).toBe("https://news.ycombinator.com");
		expect(addressUrl("http://localhost:3000/x")).toBe("http://localhost:3000/x");
		expect(addressUrl("localhost:8080")).toBe("https://localhost:8080");
		expect(addressUrl("hacker news")).toBe("https://duckduckgo.com/?q=hacker%20news");
	});
});
