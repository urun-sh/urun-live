// bun test test/fast-mode.test.ts: ⚡ fast mode on a bridge call.
//
// Runs the real LiveController on a bridge call, with the voice session, the call page's bridge, the
// call desktop, the room publisher, Sense's session and Dexter faked, and the screen's act recorded
// (ScreenShare.prototype.act). Off, the call is what it was: no Sense, no Dexter, nothing appended to
// the voice session. On, ONE Sense session and ONE Dexter session open and the call's one voice
// session is told the module contract (`session.instructions.append`); it is never replaced. Sense arms
// modules (a condition plus code): an armed module runs its code on the shown screen; a task no module
// covers escalates, the voice agent answers with a new module, and it joins Sense's questions and runs.
// Off closes Sense and Dexter. No network.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Sense } from "@urun-sh/sense";

import { browserChordCommands, parseAct, runBrowserAct, runDesktopAct, stepsBetween } from "../src/act";
import { BridgeAudio, type BridgeHandlers } from "../src/bridge-audio";
import { LiveConnection } from "../src/connection";
import { LiveController } from "../src/controller";
import { CallDesktop } from "../src/desktop";
import { DexterSession } from "../src/dexter";
import { type Module, ModuleLibrary, firstJsonObject, parseModule } from "../src/module";
import { pageUrl, runModule } from "../src/module-runner";
import { parseServerEvent, sessionStart } from "../src/protocol";
import { ScreenRoom } from "../src/screen-room";
import { ScreenShare } from "../src/screen";
import { FAST_CONTRACT, FAST_OFF } from "../src/skills";

type Frame = Record<string, unknown>;

interface FakeSession {
	handlers: { onEvent(event: ReturnType<typeof parseServerEvent>): void };
	config: Parameters<typeof sessionStart>[0];
	sent: Frame[];
	closed: boolean;
}

/** The acts the shown screen ran; `hold` keeps each one running until its signal aborts. */
const acts: { kind: string; keys?: string[] }[] = [];
let hold = false;
const realAct = ScreenShare.prototype.act;

/** Sense's sessions the front door opened: the questions it set, the mic it streamed, and whether it closed it. */
interface FakeSense {
	options: Frame;
	audio: Uint8Array[];
	questionSets: string[][];
	closed: boolean;
	wave(tMs: number, answers: Record<string, number>): void;
}
const senses: FakeSense[] = [];
let senseFails = false;
const realSession = Sense.prototype.session;

/** The Dexter sessions fast mode opened: each waits, as a queued hub session does, until its open is aborted. */
const dexterOpens: { apiKey: string; signal: AbortSignal }[] = [];
const realDexterOpen = DexterSession.open;

const realConnect = LiveConnection.connect;
const realBridgeOpen = BridgeAudio.open;
const realDesktopStart = CallDesktop.start;
const realRoomStart = ScreenRoom.start;
const savedEnv = { PATH: process.env.PATH, URUN_LIVE_XVFB: process.env.URUN_LIVE_XVFB };
let bin = "";

beforeAll(() => {
	// The share's encoder: one access unit (delimiter, IDR slice) every 20 ms, until it is killed.
	bin = fs.mkdtempSync(path.join(os.tmpdir(), "urun-live-fast-"));
	fs.writeFileSync(path.join(bin, "ffmpeg"), "#!/bin/sh\nwhile :; do printf '\\000\\000\\000\\001\\011\\360\\000\\000\\000\\001\\145\\210\\204'; sleep 0.02; done\n", { mode: 0o755 });
	process.env.PATH = `${bin}:${process.env.PATH}`;
	// desktopProblem only asks that Xvfb exists; CallDesktop.start is faked.
	process.env.URUN_LIVE_XVFB = process.execPath;
	ScreenShare.prototype.act = function (act, signal) {
		acts.push(act);
		if (!hold) return Promise.resolve();
		const { promise, reject } = Promise.withResolvers<void>();
		signal.addEventListener("abort", () => reject(new Error("preempted by the user")));
		return promise;
	};
	Sense.prototype.session = function (this: { options?: Frame }) {
		if (senseFails) throw new Error("Sense is down");
		const waves: { tMs: number; has: () => boolean; result: (id: string) => { p: number } }[] = [];
		let wake: (() => void) | undefined;
		const fake: FakeSense & Record<string, unknown> = {
			options: (this as unknown as { config?: Frame; options?: Frame }).options ?? (this as unknown as { config?: Frame }).config ?? {},
			audio: [],
			questionSets: [],
			closed: false,
			async attach({ audio }: { audio: AsyncIterable<Uint8Array> }) {
				for await (const pcm of audio) fake.audio.push(pcm);
			},
			async *run() {
				yield { tMs: 0, has: () => true, result: () => ({ p: 0 }) } as never;
				for (;;) {
					while (waves.length) yield waves.shift();
					const { promise, resolve } = Promise.withResolvers<void>();
					wake = resolve;
					await promise;
				}
			},
			setQuestions(questions: { name: string }[]) {
				fake.questionSets.push(questions.map(question => question.name));
			},
			wave(tMs: number, answers: Record<string, number>) {
				for (let i = 0; i < 2; i++) waves.push({ tMs, has: () => true, result: id => ({ p: answers[id] ?? 0 }) });
				wake?.();
			},
			onEvent: () => ({ cancel() {} }),
			close: async () => void (fake.closed = true),
		};
		senses.push(fake);
		return fake as never;
	} as never;
	DexterSession.open = ((options: { apiKey: string; signal: AbortSignal }) => {
		dexterOpens.push(options);
		return new Promise((_, reject) => options.signal.addEventListener("abort", () => reject(new Error("aborted"))));
	}) as never;
	CallDesktop.start = (async () => ({ display: ":99", stop() {} })) as never;
	ScreenRoom.start = (() => ({ running: true, grant() {}, push() {}, stop() {} })) as never;
});

afterAll(() => {
	ScreenShare.prototype.act = realAct;
	Sense.prototype.session = realSession;
	DexterSession.open = realDexterOpen;
	LiveConnection.connect = realConnect;
	BridgeAudio.open = realBridgeOpen;
	CallDesktop.start = realDesktopStart;
	ScreenRoom.start = realRoomStart;
	fs.rmSync(bin, { recursive: true, force: true });
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

let live: LiveController | undefined;
afterEach(() => {
	live?.stop();
	live = undefined;
	acts.length = 0;
	senses.length = 0;
	dexterOpens.length = 0;
	hold = false;
	senseFails = false;
});

async function fastCall() {
	const sessions: FakeSession[] = [];
	const toPage: Frame[] = [];
	const notices: string[] = [];
	let page: BridgeHandlers | undefined;
	LiveConnection.connect = (async (options: { config: FakeSession["config"] }, handlers: FakeSession["handlers"]) => {
		const session = {
			handlers,
			config: options.config,
			open: true,
			closed: false,
			sessionId: `live_${sessions.length + 1}`,
			sent: [] as Frame[],
			send: (frame: string) => session.sent.push(JSON.parse(frame) as Frame),
			close() {
				session.closed = true;
			},
		};
		sessions.push(session);
		return session;
	}) as never;
	BridgeAudio.open = (async (_url: string, handlers: BridgeHandlers) => {
		page = handlers;
		return { open: true, send: (event: Frame) => toPage.push(event), sendAudio() {}, sendH264: () => true, ackMedia() {}, end: (reason: string) => toPage.push({ type: "ended", reason }) };
	}) as never;
	const pi = { events: { emit: () => {} }, sendUserMessage: async () => {} };
	const ctx = { ui: { setStatus: () => {}, setWidget: () => {}, notify: (message: string) => notices.push(message) }, isIdle: () => true };
	const controller = new LiveController(pi as never);
	live = controller;
	await controller.start(ctx as never, { apiKey: "k", baseUrl: "https://inference.urun.sh", source: "env" }, { audio: false, bridge: { url: "ws://127.0.0.1:1/bridge" } });
	// The call's session now: a voice pick moves the call to a new one; ⚡ never does.
	const current = (): FakeSession => sessions[sessions.length - 1] as FakeSession;
	const event = (frame: Frame): void => current().handlers.onEvent(parseServerEvent(JSON.stringify(frame)));
	const appends = (channel: string): Frame[] => current().sent.filter(frame => frame.type === `session.${channel}.append`);
	const heard = (): number => current().sent.filter(frame => frame.type === "session.input_audio.append").length;
	return { controller, session: sessions[0] as FakeSession, sessions, current, toPage, notices, page: () => page as BridgeHandlers, event, appends, heard };
}
type Call = Awaited<ReturnType<typeof fastCall>>;

/** Waits until `check` holds, failing after 3 s. */
async function until(check: () => boolean, what: string): Promise<void> {
	for (let waited = 0; !check(); waited += 20) {
		if (waited > 3_000) throw new Error(`timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

/** The page's ⚡ toggle on. */
async function fastOn(call: Call): Promise<void> {
	call.page().onFast(true);
	await until(() => call.controller.fast && call.toPage.some(e => e.type === "fast" && e.on), "fast mode on");
}

/** The shared screen on (acts reach the recorded `ScreenShare.prototype.act`). */
async function screenOn(call: Call): Promise<void> {
	await call.controller.setShare("computer", true);
	await until(() => call.toPage.some(e => e.type === "screen" && e.on), "the screen on");
}

/** A 20 ms chunk of mic, `n` times, then waits for Sense to have taken them. */
async function speak(call: Call, n: number): Promise<void> {
	const sense = senses[0] as FakeSense;
	const before = sense.audio.length;
	for (let i = 0; i < n; i++) call.page().onAudio(new Uint8Array(960));
	await until(() => sense.audio.length === before + n, "the mic reaches Sense");
}

/** An utterance Sense hears as a task no module covers, then the caller going quiet. */
function uncovered(): void {
	const sense = senses[0] as FakeSense;
	sense.wave(0, { user_speaking: 0.9, m_escalate: 0.9 });
	for (let t = 80; t <= 560; t += 80) sense.wave(t, { user_speaking: 0.1 });
}

const WRITTEN = 'Sure. {"name":"press_enter","when":"are they asking to press enter?","code":"await press(\'Enter\')"}';

describe("fast mode", () => {
	it("off: no Sense, no Dexter, nothing appended to the voice session, and the page hears it off", async () => {
		const call = await fastCall();
		await until(() => call.toPage.some(e => e.type === "fast"), "the fast frame");
		expect(call.toPage.find(e => e.type === "fast")).toEqual({ type: "fast", on: false });
		expect(senses).toHaveLength(0);
		expect(dexterOpens).toHaveLength(0);
		expect(call.appends("instructions")).toEqual([]);
		call.page().onAudio(new Uint8Array(960));
		expect(call.heard()).toBe(1);
	});

	it("⚡ on opens ONE Sense and ONE Dexter session and appends the contract to the one voice session; ⚡ off closes both and appends the off text; the session never changes", async () => {
		const call = await fastCall();
		expect(JSON.parse(sessionStart(call.session.config)).session.model).toBe("voice-agent");
		await fastOn(call);
		expect(call.toPage.at(-1)).toEqual({ type: "fast", on: true });
		expect(call.sessions).toHaveLength(1);
		expect(senses).toHaveLength(1);
		expect((senses[0] as FakeSense).questionSets.at(-1)).toEqual(["user_speaking", "m_scroll_down", "m_scroll_up", "m_go_back", "m_escalate"]);
		expect(dexterOpens).toHaveLength(1);
		expect(dexterOpens[0]?.apiKey).toBe("k");
		const appends = call.appends("instructions");
		expect(appends[0]?.content).toBe(FAST_CONTRACT);
		expect(appends[0]?.delegation_id).toBeNull();
		expect(appends.length).toBeGreaterThanOrEqual(2);

		// With ⚡ on the mic goes to Sense, not to the voice session.
		await speak(call, 1);
		expect(call.heard()).toBe(0);

		call.page().onFast(false);
		await until(() => !call.controller.fast && call.toPage.at(-1)?.type === "fast", "fast mode off");
		expect(call.sessions).toHaveLength(1);
		expect((senses[0] as FakeSense).closed).toBe(true);
		expect(dexterOpens[0]?.signal.aborted).toBe(true);
		expect(call.appends("instructions").at(-1)?.content).toBe(FAST_OFF);
		call.page().onAudio(new Uint8Array(960));
		expect(call.heard()).toBe(1);

		await fastOn(call);
		expect(senses).toHaveLength(2);
		expect(dexterOpens).toHaveLength(2);
		expect(call.sessions).toHaveLength(1);
	});

	it("a voice pick while ⚡ is on moves the call to a new voice session that is told the contract again; Sense and Dexter stay", async () => {
		const call = await fastCall();
		await fastOn(call);
		await call.controller.setVoice("Diana");
		expect(call.sessions).toHaveLength(2);
		expect(call.appends("instructions")[0]?.content).toBe(FAST_CONTRACT);
		expect(senses).toHaveLength(1);
		expect((senses[0] as FakeSense).closed).toBe(false);
		expect(dexterOpens).toHaveLength(1);
	});

	it("Sense not opening: ⚡ stays off and the page shows it unavailable", async () => {
		const call = await fastCall();
		senseFails = true;
		call.page().onFast(true);
		await until(() => call.toPage.some(e => e.type === "status" && e.text === "⚡ unavailable"), "⚡ unavailable");
		expect(call.controller.fast).toBe(false);
		expect(call.toPage.at(-1)).toEqual({ type: "fast", on: false });
		expect(call.sessions).toHaveLength(1);
		expect(dexterOpens).toHaveLength(0);
		expect(call.appends("instructions")).toEqual([]);
	});

	it("an armed module runs once on its rising edge and the request is then covered: no escalation", async () => {
		const call = await fastCall();
		await fastOn(call);
		await speak(call, 3);
		const sense = senses[0] as FakeSense;
		sense.wave(0, { user_speaking: 0.9, m_scroll_down: 0.9 });
		sense.wave(80, { user_speaking: 0.9, m_scroll_down: 0.9, m_escalate: 0.9 });
		await until(() => call.notices.some(n => n.includes("scroll_down failed")), "scroll_down ran (and failed: no shared screen)");
		expect(call.notices.filter(n => n.includes("[fast] run scroll_down"))).toHaveLength(1);
		for (let t = 160; t < 800; t += 80) sense.wave(t, { user_speaking: 0.1 });
		await Bun.sleep(50);
		expect(call.heard()).toBe(0);
		expect(call.notices.some(n => n.includes("escalate:"))).toBe(false);
	});

	it("a task no module covers: the utterance is replayed to the voice agent, its JSON reply becomes a module Sense arms and the screen runs; the reply is never shown", async () => {
		const call = await fastCall();
		await fastOn(call);
		await screenOn(call);
		await speak(call, 10);
		uncovered();
		await until(() => call.heard() === 10, "the utterance replayed to the voice agent");
		// While the escalation waits the live mic reaches the voice agent too.
		call.page().onAudio(new Uint8Array(960));
		expect(call.heard()).toBe(11);

		// A delegation is the voice agent failing: it is told once to write the module, and the coding agent never gets the request.
		call.event({ type: "session.delegation.created", delegation: { id: "d1", target: "agent" } });
		call.event({ type: "session.delegation.created", delegation: { id: "d2", target: "agent" } });
		const nudges = call.appends("thinking");
		expect(nudges).toHaveLength(1);
		expect(nudges[0]?.delegation_id).toBe("d1");
		expect(call.current().sent.filter(frame => frame.type === "conversation.item.create")).toHaveLength(1);

		call.event({ type: "session.output_transcript.delta", delta: "Sure. " });
		call.event({ type: "session.output_transcript.delta", delta: WRITTEN.slice(6) });
		await until(() => acts.length === 1, "the written module ran");
		expect([acts[0]?.kind, acts[0]?.keys]).toEqual(["key", ["Enter"]]);
		expect((senses[0] as FakeSense).questionSets.at(-1)?.slice(-2)).toEqual(["m_escalate", "m_press_enter"]);
		expect(call.notices.some(n => n.includes("module press_enter written in"))).toBe(true);
		expect(call.toPage.some(e => e.type === "transcript" && e.who === "bot")).toBe(false);
		call.page().onAudio(new Uint8Array(960));
		expect(call.heard()).toBe(11);

		// The written module is armed now: its condition fires it with no voice agent in between.
		(senses[0] as FakeSense).wave(800, { user_speaking: 0.1 });
		(senses[0] as FakeSense).wave(900, { user_speaking: 0.9, m_press_enter: 0.9 });
		await until(() => acts.length === 2, "the armed written module ran");
		expect(call.sessions).toHaveLength(1);
	});

	it("a reply that is no module is refused and nothing runs", async () => {
		const call = await fastCall();
		await fastOn(call);
		await screenOn(call);
		await speak(call, 2);
		uncovered();
		await until(() => call.heard() > 0, "the replay");
		call.event({ type: "session.output_transcript.delta", delta: '{"name":"Bad Name","when":"x","code":"y"}' });
		await until(() => call.notices.some(n => n.includes("was refused: name must be snake_case")), "the refusal");
		expect(acts).toHaveLength(0);
	});

	it("the caller taking control stops the running module", async () => {
		const call = await fastCall();
		await fastOn(call);
		await screenOn(call);
		hold = true;
		await speak(call, 2);
		uncovered();
		await until(() => call.heard() > 0, "the replay");
		call.event({ type: "session.output_transcript.delta", delta: '{"name":"two_keys","when":"are they asking for two keys?","code":"await press(\'a\'); await press(\'b\')"}' });
		await until(() => acts.length === 1, "the first key running");
		call.page().onControl(true);
		await until(() => call.notices.some(n => n.includes("two_keys failed") && n.includes("preempted by the user")), "the module stopped");
		expect(acts).toHaveLength(1);
	});
});

describe("fast mode modules", () => {
	const written = (n: number | string): Module => ({ name: `m${n}`, when: "w", code: "", origin: "written" });

	it("firstJsonObject and parseModule take the first balanced object past a line of words, and refuse what is not a module", () => {
		expect(firstJsonObject('words {"a":"}"} {"b":1}')).toBe('{"a":"}"}');
		expect(firstJsonObject("no json")).toBeUndefined();
		expect(parseModule(WRITTEN)).toEqual({ name: "press_enter", when: "are they asking to press enter?", code: "await press('Enter')", origin: "written" });
		expect(parseModule("hello")).toBe("the reply holds no JSON object");
		expect(parseModule('{"name":"x","when":"y"}')).toBe("code must be JavaScript");
		expect(parseModule(`{"name":"x","when":"y","code":"${"a".repeat(4001)}"}`)).toMatch(/longer than/);
	});

	it("the library keeps the built-ins, replaces a written module of the same name, and drops the oldest past 12", () => {
		let changes = 0;
		const library = new ModuleLibrary(() => changes++);
		expect(() => library.add({ ...written(0), name: "escalate" })).toThrow(/built-in/);
		for (let n = 0; n < 14; n++) library.add(written(n));
		expect(changes).toBe(14);
		expect(library
			.list()
			.filter(m => m.origin === "written")
			.map(m => m.name)).toEqual(Array.from({ length: 12 }, (_, i) => `m${i + 2}`));
		expect(library.list().filter(m => m.origin !== "written")).toHaveLength(4);
	});

	it("runModule gives the code the helpers, fixes bare hosts, refuses after abort, and times out", async () => {
		const calls: unknown[][] = [];
		const host = new Proxy({}, { get: (_, name) => async (...args: unknown[]) => (calls.push([name, ...args]), name === "evaluate" ? 42 : undefined) });
		const module = (code: string): Module => ({ name: "t", when: "w", code, origin: "written" });
		await runModule(module("await goto('news.ycombinator.com'); const n = await evaluate('1+1'); await click('link', 'comments' + n)"), host as never, new AbortController().signal);
		expect(calls).toEqual([["goto", "https://news.ycombinator.com"], ["evaluate", "1+1"], ["click", "link", "comments42"]]);
		expect(pageUrl("http://a.test/")).toBe("http://a.test/");
		const aborted = new AbortController();
		aborted.abort();
		await expect(runModule(module("await press('a')"), host as never, aborted.signal)).rejects.toThrow("preempted by the user");
		await expect(runModule(module("await sleep(5000)"), host as never, new AbortController().signal, 30)).rejects.toThrow(/ran past/);
		await expect(runModule(module("await ("), host as never, new AbortController().signal)).rejects.toThrow(/does not compile/);
	});
});

describe("fast mode wire", () => {
	it("session.start carries no fast fields: fast mode never changes the session", () => {
		const start = JSON.parse(sessionStart({ model: "m", instructions: "i" }));
		expect(start.session).toEqual({ model: "m", instructions: "i", audio: { format: { type: "audio/pcm", rate: 24000 } }, delegation: { type: "client" } });
	});

	it("parses the session's room, and function calls no longer exist", () => {
		expect(parseServerEvent(JSON.stringify({ type: "session.media", sfu: { url: "wss://sfu", token: "t", gen: 3, room: "r" } }))).toEqual({
			type: "session.media",
			grant: { url: "wss://sfu", token: "t", gen: 3, room: "r" },
		});
		expect(parseServerEvent(JSON.stringify({ type: "session.media", sfu: { url: "wss://sfu", gen: 3, room: "r" } }))).toBeUndefined();
		expect(parseServerEvent(JSON.stringify({ type: "response.function_call_arguments.done", call_id: "c1", name: "act", arguments: "{}" }))).toMatchObject({ type: "other" });
	});
});

describe("act", () => {
	const signal = new AbortController().signal;
	/** The shown tab, answering Page.navigate with `errorText` when given. */
	const tab = (errorText?: string) => {
		const sent: [string, unknown][] = [];
		return {
			sent,
			viewport: { width: 1920, height: 1080 },
			frame: { width: 1920, height: 1080 },
			send: async (method: string, params: unknown) => (sent.push([method, params]), method === "Page.navigate" ? { frameId: "f", ...(errorText ? { errorText } : {}) } : {}),
		};
	};

	it("refuses acts that cannot run", () => {
		expect(parseAct({ kind: "type" })).toBe("type needs text");
		expect(parseAct({ kind: "key", keys: [] })).toBe("key needs keys");
		expect(parseAct({ kind: "drag", x: 1, y: 2 })).toBe("drag needs a path of two points, or x, y and dx, dy");
		expect(parseAct({ kind: "drag", path: [[1, 2], ["a", 3]] })).toBe("path must be [[x, y], ...]");
		expect(parseAct({ kind: "scroll", x: 1, y: 1, dy: 300, keys: "Enter", target: { css: "" } })).toEqual({ kind: "scroll", x: 1, y: 1, dy: 300, keys: ["Enter"] });
		expect(parseAct({ kind: "navigate" })).toBe("navigate needs url");
		expect(parseAct({ kind: "navigate", url: "file:///etc/passwd" })).toBe('navigate needs an http or https url, not "file:///etc/passwd"');
	});

	it("navigate takes an http(s) url, and a bare host as https", () => {
		expect(parseAct({ kind: "navigate", url: " news.ycombinator.com " })).toEqual({ kind: "navigate", url: "https://news.ycombinator.com/" });
		expect(parseAct({ kind: "navigate", url: "http://127.0.0.1:8080/a?b=1" })).toEqual({ kind: "navigate", url: "http://127.0.0.1:8080/a?b=1" });
	});

	it("navigate loads the url in the shown tab with Page.navigate, and fails with Chromium's reason", async () => {
		const shown = tab();
		await runBrowserAct(shown as never, { kind: "navigate", url: "https://example.com/" }, signal);
		expect(shown.sent).toEqual([["Page.navigate", { url: "https://example.com/" }]]);
		await expect(runBrowserAct(tab("net::ERR_NAME_NOT_RESOLVED") as never, { kind: "navigate", url: "https://nowhere.invalid/" }, signal)).rejects.toThrow(
			"navigate to https://nowhere.invalid/ failed: net::ERR_NAME_NOT_RESOLVED",
		);
	});

	it("navigate refuses on the desktop, before touching it", async () => {
		const x11 = {
			move() {
				throw new Error("touched");
			},
		};
		await expect(runDesktopAct(x11 as never, { kind: "navigate", url: "https://example.com/" }, signal)).rejects.toThrow("navigate needs the shared browser on screen");
	});

	it("presses a chord's modifiers around its key, with CDP's modifier bits", () => {
		const events = browserChordCommands("ctrl+Shift+t").map(({ params }) => [params.type, params.key, params.modifiers]);
		expect(events).toEqual([
			["rawKeyDown", "Control", 2],
			["rawKeyDown", "Shift", 10],
			["rawKeyDown", "t", 10],
			["keyUp", "t", 10],
			["keyUp", "Shift", 2],
			["keyUp", "Control", 0],
		]);
		expect(browserChordCommands("enter")[0]?.params).toMatchObject({ type: "keyDown", key: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
	});

	it("steps a drag at most 40 px at a time and ends on its point", () => {
		const steps = stepsBetween({ x: 0, y: 0 }, { x: 100, y: 0 });
		expect(steps).toEqual([{ x: 100 / 3, y: 0 }, { x: 200 / 3, y: 0 }, { x: 100, y: 0 }]);
	});
});
