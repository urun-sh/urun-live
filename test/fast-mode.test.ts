// bun test test/: ⚡ fast mode end to end. A stub voice session streams planner programs and replays
// `act` and `overlay` calls against the call's real headless Chromium (needs a Chromium: Playwright's,
// or URUN_LIVE_CHROMIUM, and ffmpeg for the share's encoder), with a stub call page on the bridge and
// a stub Sense: its HTTP check answers yes, and the test speaks for its realtime front door.
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { Server, ServerWebSocket } from "bun";

import { browserChordCommands, parseAct, stepsBetween } from "../src/act";
import { LiveController } from "../src/controller";
import { DexterSession } from "../src/dexter";
import { parseServerEvent, sessionStart } from "../src/protocol";
import { findChromium } from "../src/screen";

type Frame = Record<string, unknown>;

/** Frames one side received, awaitable by shape. */
class Inbox {
	frames: Frame[] = [];
	#waiters: { match: (frame: Frame) => boolean; resolve: (frame: Frame) => void }[] = [];

	push(frame: Frame): void {
		this.frames.push(frame);
		for (const waiter of [...this.#waiters]) {
			if (!waiter.match(frame)) continue;
			this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
			waiter.resolve(frame);
		}
	}

	/** The first frame from index `from` on that matches. */
	next(match: (frame: Frame) => boolean, from = 0, timeoutMs = 20_000): Promise<Frame> {
		const seen = this.frames.slice(from).find(match);
		if (seen) return Promise.resolve(seen);
		const { promise, resolve, reject } = Promise.withResolvers<Frame>();
		const timer = setTimeout(() => reject(new Error(`no matching frame within ${timeoutMs} ms; got ${JSON.stringify(this.frames.slice(from).slice(-8))}`)), timeoutMs);
		this.#waiters.push({ match, resolve: frame => (clearTimeout(timer), resolve(frame)) });
		return promise;
	}
}

const FIXTURE = `<!doctype html><title>fast fixture</title>
<body style="margin:0;height:4000px">
<button id="btn" style="position:absolute;left:100px;top:100px;width:200px;height:100px" onclick="window.clicks=(window.clicks||0)+1">B</button>
<input id="field" style="position:absolute;left:100px;top:400px;width:400px;height:40px">
<div id="far" style="position:absolute;left:100px;top:3000px;width:100px;height:50px" onclick="window.far=1">far</div>
<button id="star" aria-pressed="false" style="position:absolute;left:700px;top:100px" onclick="this.setAttribute('aria-pressed','true')">Star</button>
<label style="position:absolute;left:700px;top:200px">Search <input id="q"></label>
<button style="position:absolute;left:700px;top:300px" onclick="setTimeout(()=>{const d=document.createElement('div');d.textContent='Results ready';document.body.append(d)},100)">Show</button>
</body>`;

const chrome = findChromium();

describe.skipIf(!chrome)("fast mode against a stub session and the call's Chromium", () => {
	const session = new Inbox();
	const page = new Inbox();
	let sessionSocket: ServerWebSocket<unknown> | undefined;
	/** Sense's realtime session (the front door), and what the call sent it. */
	let senseSocket: ServerWebSocket<unknown> | undefined;
	const sense = new Inbox();
	let pageSocket: ServerWebSocket<unknown> | undefined;
	let server: Server<unknown>;
	let bridge: Server<unknown>;
	const notices = new Inbox();
	/** The `until`s Sense was asked, in order. */
	const sensed: string[] = [];
	/** PCM frames the page received (tag 0, or untagged PCM of a zero first sample). */
	let pageAudio = 0;
	const controller = new LiveController({
		events: { emit() {} },
		sendUserMessage: async () => {},
		sendMessage() {},
	} as never);
	let tab: { evaluate(expression: string): Promise<unknown> };
	let callSeq = 0;

	/** The stub session calls `name` on the client and resolves with its parsed output. */
	async function call(name: string, args: Frame): Promise<Frame> {
		const callId = `call_${++callSeq}`;
		const from = session.frames.length;
		sessionSocket?.send(JSON.stringify({ type: "response.function_call_arguments.done", call_id: callId, name, arguments: JSON.stringify(args) }));
		const answer = await session.next(frame => (frame.item as Frame | undefined)?.call_id === callId, from);
		return JSON.parse((answer.item as Frame).output as string);
	}

	// Fast mode's held Dexter session stays queued, as on a busy hub, without dialing it.
	const dexterOpen = DexterSession.open;
	beforeAll(async () => {
		DexterSession.open = options => new Promise((_, reject) => options.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
		server = Bun.serve({
			port: 0,
			fetch(request, srv) {
				const { pathname } = new URL(request.url);
				if (pathname === "/fixture") return new Response(FIXTURE, { headers: { "content-type": "text/html" } });
				if (pathname === "/v1/systemone") {
					return request.json().then(body => {
						sensed.push((body as { questions: { q: { instructions: string } } }).questions.q.instructions);
						return Response.json({ answers: { q: { type: "noul", choice: "true" } } });
					});
				}
				if (pathname === "/second") return new Response("<!doctype html><title>second</title>", { headers: { "content-type": "text/html" } });
				const data = new URL(request.url).searchParams.get("model") === "sense-latest:bf16" ? "sense" : "session";
				return srv.upgrade(request, { data }) ? undefined : new Response("no", { status: 400 });
			},
			websocket: {
				open(ws) {
					if (ws.data === "sense") senseSocket = ws;
					else sessionSocket = ws;
				},
				message(ws, message) {
					const frame = JSON.parse(String(message)) as Frame;
					if (ws.data === "sense") return sense.push(frame);
					session.push(frame);
					if (frame.type === "session.start") ws.send(JSON.stringify({ type: "session.started", session: { id: "sess_stub" } }));
				},
			},
		});
		bridge = Bun.serve({
			port: 0,
			fetch: (request, srv) => (srv.upgrade(request, { data: undefined }) ? undefined : new Response("no", { status: 400 })),
			websocket: {
				open(ws) {
					pageSocket = ws;
				},
				message(_ws, message) {
					if (typeof message === "string") page.push(JSON.parse(message) as Frame);
					else if (message[0] === 0) pageAudio += 1;
				},
			},
		});
		const ctx = {
			ui: { setStatus() {}, setWidget() {}, notify: (message: string) => notices.push({ text: message }) },
			isIdle: () => true,
		};
		await controller.start(ctx as never, { apiKey: "stub", baseUrl: `http://127.0.0.1:${server.port}`, source: "env" }, { audio: false, bridge: { url: `ws://127.0.0.1:${bridge.port}` } });
		const { cdpUrl } = await controller.setShare("browser", true);
		const opened = (await (await fetch(`${cdpUrl}/json/new?http://127.0.0.1:${server.port}/fixture`, { method: "PUT" })).json()) as { webSocketDebuggerUrl: string };
		await page.next(frame => frame.type === "screen" && String(frame.title).endsWith("/fixture"));
		const socket = new WebSocket(opened.webSocketDebuggerUrl);
		const open = Promise.withResolvers<void>();
		socket.addEventListener("open", () => open.resolve());
		await open.promise;
		let id = 0;
		tab = {
			evaluate(expression) {
				const ask = ++id;
				const { promise, resolve } = Promise.withResolvers<unknown>();
				const onMessage = (event: MessageEvent) => {
					const reply = JSON.parse(String(event.data));
					if (reply.id !== ask) return;
					socket.removeEventListener("message", onMessage);
					resolve(reply.result?.result?.value);
				};
				socket.addEventListener("message", onMessage);
				socket.send(JSON.stringify({ id: ask, method: "Runtime.evaluate", params: { expression, returnByValue: true } }));
				return promise;
			},
		};
	}, 90_000);

	afterAll(() => {
		controller.stop();
		DexterSession.open = dexterOpen;
		server?.stop(true);
		bridge?.stop(true);
	});

	it("off: session.start carries no fast field, the page hears fast off, and calls go unanswered", async () => {
		const start = session.frames.find(frame => frame.type === "session.start");
		expect(start?.session).not.toHaveProperty("fast");
		expect(await page.next(frame => frame.type === "fast")).toEqual({ type: "fast", on: false });
		const from = session.frames.length;
		sessionSocket?.send(JSON.stringify({ type: "response.function_call_arguments.done", call_id: "off_1", name: "act", arguments: JSON.stringify({ kind: "click", x: 200, y: 150 }) }));
		// Nothing answers a call with fast mode off, so only a real wait can show it stays unanswered.
		await Bun.sleep(500);
		expect(session.frames.slice(from)).toEqual([]);
		expect(await tab.evaluate("window.clicks ?? 0")).toBe(0);
	});

	it("the ⚡ toggle moves the call to the planner session and answers the page", async () => {
		const from = page.frames.length;
		const starts = session.frames.filter(frame => frame.type === "session.start").length;
		pageSocket?.send(JSON.stringify({ type: "fast", on: true }));
		expect(await page.next(frame => frame.type === "fast", from)).toEqual({ type: "fast", on: true });
		const start = session.frames.filter(frame => frame.type === "session.start")[starts];
		expect(start?.session).toMatchObject({ model: "s2s-fastmode", fast: { on: true }, turn_detection: { type: "pass_through" } });
		expect((start?.session as Frame).instructions).toStartWith("OUTPUT CONTRACT.");
		// Sense's front door opened first: who the caller's words are for, and whether someone is speaking.
		const update = await sense.next(frame => frame.type === "session.update");
		expect(Object.keys(JSON.parse(String((update?.session as Frame).instructions)).questions)).toEqual(["route", "user_speaking"]);
	});

	it("the caller's mic reaches Sense, and the planner only once Sense routes the turn to it, replayed from before it began", async () => {
		const heard = (): Frame[] => session.frames.filter(frame => frame.type === "session.input_audio.append");
		const before = heard().length;
		// 20 ms of untagged mic PCM from the call page.
		const mic = Buffer.alloc(960, 7);
		pageSocket?.send(mic);
		await sense.next(frame => frame.type === "input_audio_buffer.append");
		await sense.next(frame => frame.type === "response.create");
		expect(heard()).toHaveLength(before);
		const from = session.frames.length;
		// One wave: a decision line per question, at one media time; the next wave's first line closes it.
		const wave = (t_ms: number): string =>
			[
				{ id: "route", choice: "voice_agent", confidence: 0.9 },
				{ id: "user_speaking", choice: "true", confidence: 0.9, probabilities: { true: 0.9, false: 0.1 } },
			]
				.map(line => `${JSON.stringify({ event: "sense.decision", ...line, t_ms })}\n`)
				.join("");
		senseSocket?.send(JSON.stringify({ type: "response.output_text.delta", delta: wave(0) + wave(80) + wave(160) }));
		const replay = await session.next(frame => frame.type === "session.input_audio.append", from);
		expect(replay.audio).toBe(mic.toString("base64"));
	});

	it("the planner's program runs on the shared tab as it streams, and its voice never reaches the page", async () => {
		const program = [
			"```python",
			`step("star", until="Is Star pressed?", do=lambda: dom.click("button", "Star"))`,
			`step("search", until="Does Search show 'fast loop'?", do=lambda: dom.fill("textbox", "Search", "fast loop"))`,
			`step("show", until="Does the page say 'Results ready'?", do=lambda: dom.click("button", "Show"))`,
			"done()",
			"```",
		].join("\n");
		const noticed = notices.frames.length;
		const pageFrom = page.frames.length;
		const audioFrom = pageAudio;
		const pcm = Buffer.alloc(4800);
		for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 4)), i * 2);
		sessionSocket?.send(JSON.stringify({ type: "session.output_audio.delta", delta: pcm.toString("base64") }));
		// Streamed in pieces, as the planner writes it.
		for (let i = 0; i < program.length; i += 7) sessionSocket?.send(JSON.stringify({ type: "session.output_transcript.delta", delta: program.slice(i, i + 7) }));
		await notices.next(frame => frame.text === "uRun Live fast mode: the task is done.", noticed);
		expect(await tab.evaluate("[document.querySelector('#star').getAttribute('aria-pressed'), document.querySelector('#q').value, document.body.innerText.includes('Results ready')]")).toEqual([
			"true",
			"fast loop",
			true,
		]);
		// The page confirmed every step; Sense only checked the last one at done().
		expect(sensed).toEqual(["Does the page say 'Results ready'?"]);
		// The audio went out on the bridge before the program's text, which the page has had: none of it played.
		await page.next(frame => frame.type === "transcript", pageFrom);
		expect(pageAudio).toBe(audioFrom);
	}, 30_000);

	it("acts land on the shared tab: by point, by target, falling back to the point, typing and chords", async () => {
		// Act points are pixels of the 1920x1080 frame, where the tab's page sits scaled to fit and centred.
		const [width, height] = (await tab.evaluate("[innerWidth, innerHeight]")) as [number, number];
		const scale = Math.min(1920 / width, 1080 / height);
		const button = { x: (1920 - width * scale) / 2 + 200 * scale, y: (1080 - height * scale) / 2 + 150 * scale };
		const clickFrom = page.frames.length;
		const click = await call("act", { kind: "click", ...button });
		expect(click).toMatchObject({ ok: true });
		expect(typeof click.ms).toBe("number");
		expect(await tab.evaluate("window.clicks")).toBe(1);
		expect(await page.next(frame => frame.type === "pointer", clickFrom)).toEqual({ type: "pointer", x: button.x / 1920, y: button.y / 1080, click: true });

		expect(await call("act", { kind: "click", ...button, target: { css: "#missing" } })).toMatchObject({ ok: true });
		expect(await tab.evaluate("window.clicks")).toBe(2);

		expect(await call("act", { kind: "type", text: "hello", target: { css: "#field" } })).toMatchObject({ ok: true });
		expect(await tab.evaluate("document.querySelector('#field').value")).toBe("hello");
		expect(await call("act", { kind: "key", keys: ["Control+a"] })).toMatchObject({ ok: true });
		expect(await call("act", { kind: "type", text: "X" })).toMatchObject({ ok: true });
		expect(await tab.evaluate("document.querySelector('#field').value")).toBe("X");

		expect(await call("act", { kind: "click", target: { css: "#far" } })).toMatchObject({ ok: true });
		expect(await tab.evaluate("window.far")).toBe(1);

		expect(await call("act", { kind: "fly" })).toMatchObject({ ok: false, error: 'unknown act kind "fly"' });
	}, 60_000);

	it("overlays go to the page", async () => {
		const from = page.frames.length;
		expect(await call("overlay", { id: "o1", shape: "circle", x: 960, y: 540, w: 120, style: { color: "#0f0" } })).toEqual({ ok: true });
		expect(await page.next(frame => frame.type === "overlay", from)).toEqual({ type: "overlay", id: "o1", shape: "circle", x: 960, y: 540, w: 120, style: { color: "#0f0" } });
		expect(await call("overlay", { id: "o1", shape: "box" })).toEqual({ ok: false, error: "box needs x, y" });
	});

	it("navigate opens a site in the shared tab, and the share follows it", async () => {
		const from = page.frames.length;
		expect(await call("act", { kind: "navigate", url: `http://127.0.0.1:${server.port}/second` })).toMatchObject({ ok: true });
		expect(await tab.evaluate("location.pathname")).toBe("/second");
		await page.next(frame => frame.type === "screen" && String(frame.title).endsWith("/second"), from);
		const refused = await call("act", { kind: "navigate", url: "http://127.0.0.1:1/" });
		expect(refused.ok).toBe(false);
		expect(refused.error).toMatch(/^navigate to http:\/\/127\.0\.0\.1:1\/ failed: net::ERR_/);
		expect(await call("act", { kind: "navigate", url: "javascript:alert(1)" })).toMatchObject({ ok: false, error: 'navigate needs an http or https url, not "javascript:alert(1)"' });
	}, 30_000);

	it("the caller taking control stops the running act and tells the session", async () => {
		// A long drag: hundreds of pointer steps, still running when the caller takes control.
		const path = Array.from({ length: 200 }, (_, i) => [i % 2 ? 1800 : 100, 100 + (i % 10) * 90]);
		const from = page.frames.length;
		const answer = call("act", { kind: "drag", path });
		// The page's cursor moves as the act starts.
		await page.next(frame => frame.type === "pointer" && frame.x === 100 / 1920, from);
		pageSocket?.send(JSON.stringify({ type: "control", human: true }));
		const preempt = await session.next(frame => frame.type === "session.user_preempt");
		expect(typeof preempt.at).toBe("number");
		expect(await answer).toMatchObject({ ok: false });
		expect(await call("act", { kind: "click", x: 200, y: 150 })).toMatchObject({ ok: false, error: "the user has control of the screen" });
		pageSocket?.send(JSON.stringify({ type: "control", human: false }));
		await page.next(frame => frame.type === "control" && frame.human === false, page.frames.length - 1);
	}, 30_000);

	it("a caller's click takes the screen mid act, a bare move never does, and talking after 3 s idle gives it back", async () => {
		const path = Array.from({ length: 200 }, (_, i) => [i % 2 ? 1800 : 100, 100 + (i % 10) * 90]);
		const from = page.frames.length;
		const answer = call("act", { kind: "drag", path });
		await page.next(frame => frame.type === "pointer" && frame.x === 100 / 1920, from);
		const sent = session.frames.length;
		pageSocket?.send(JSON.stringify({ type: "input", kind: "pointer", action: "move", x: 0.5, y: 0.5 }));
		// A move answers nothing, so only a real wait can show it took nothing.
		await Bun.sleep(200);
		expect(page.frames.slice(from).some(frame => frame.type === "control" && frame.human === true)).toBe(false);
		expect(session.frames.slice(sent).some(frame => frame.type === "session.user_preempt")).toBe(false);

		pageSocket?.send(JSON.stringify({ type: "input", kind: "pointer", action: "down", x: 0.5, y: 0.5 }));
		pageSocket?.send(JSON.stringify({ type: "input", kind: "pointer", action: "up", x: 0.5, y: 0.5 }));
		await page.next(frame => frame.type === "control" && frame.human === true, from);
		await session.next(frame => frame.type === "session.user_preempt", sent);
		expect(await answer).toMatchObject({ ok: false });
		expect(await call("act", { kind: "click", x: 200, y: 150 })).toMatchObject({ ok: false, error: "the user has control of the screen" });

		// The caller's input rests 4 s, then they talk.
		const back = page.frames.length;
		setSystemTime(new Date(Date.now() + 4_000));
		sessionSocket?.send(JSON.stringify({ type: "session.input_transcript.delta", delta: "okay, go ahead", start_ms: 0, end_ms: 0 }));
		await page.next(frame => frame.type === "control" && frame.human === false, back);
		setSystemTime();
	}, 30_000);

	it("fast off and on again switch the s2s-fastmode session in place, and with fast off calls go unanswered", async () => {
		const starts = session.frames.filter(frame => frame.type === "session.start").length;
		const toggle = async (on: boolean): Promise<Frame> => {
			const from = page.frames.length;
			const sent = session.frames.length;
			pageSocket?.send(JSON.stringify({ type: "fast", on }));
			expect(await page.next(frame => frame.type === "fast", from)).toEqual({ type: "fast", on });
			return session.next(frame => frame.type === "session.update", sent);
		};
		const prompt = (update: Frame): string => String(((update.session as Frame).fast as Frame).instructions);
		const off = await toggle(false);
		expect(off.session).toMatchObject({ fast: { on: false }, turn_detection: { type: "smart_turn" } });
		expect(off.session).not.toHaveProperty("instructions");
		expect(prompt(off)).not.toStartWith("OUTPUT CONTRACT.");
		const on = await toggle(true);
		expect(on.session).toMatchObject({ fast: { on: true }, turn_detection: { type: "pass_through" } });
		expect(prompt(on)).toStartWith("OUTPUT CONTRACT.");
		await toggle(false);
		expect(session.frames.filter(frame => frame.type === "session.start")).toHaveLength(starts);
		const before = session.frames.length;
		sessionSocket?.send(JSON.stringify({ type: "response.function_call_arguments.done", call_id: "off_2", name: "act", arguments: "{}" }));
		// As above: a call left unanswered shows only by waiting.
		await Bun.sleep(300);
		expect(session.frames.slice(before)).toEqual([]);
		expect(notices.frames.filter(notice => /error/i.test(String(notice.text)))).toEqual([]);
	});
});

describe("fast mode wire", () => {
	it("session.start is unchanged with fast mode off", () => {
		const off = JSON.parse(sessionStart({ model: "m", instructions: "i" }));
		expect(off.session).toEqual({ model: "m", instructions: "i", audio: { format: { type: "audio/pcm", rate: 24000 } }, delegation: { type: "client" } });
		expect(JSON.parse(sessionStart({ model: "m", instructions: "i", fast: true })).session.fast).toEqual({ on: true });
		expect(JSON.parse(sessionStart({ model: "m", instructions: "i", turnDetection: "pass_through" })).session.turn_detection).toEqual({ type: "pass_through" });
	});

	it("parses function calls and the session's room", () => {
		expect(parseServerEvent(JSON.stringify({ type: "response.function_call_arguments.done", call_id: "c1", name: "act", arguments: '{"kind":"click","x":1,"y":2}' }))).toEqual({
			type: "session.function_call",
			callId: "c1",
			name: "act",
			arguments: { kind: "click", x: 1, y: 2 },
		});
		expect(parseServerEvent(JSON.stringify({ type: "response.function_call_arguments.done", call_id: "c2", name: "act", arguments: "not json" }))).toMatchObject({ arguments: {} });
		expect(parseServerEvent(JSON.stringify({ type: "session.media", sfu: { url: "wss://sfu", token: "t", gen: 3, room: "r" } }))).toEqual({
			type: "session.media",
			grant: { url: "wss://sfu", token: "t", gen: 3, room: "r" },
		});
		expect(parseServerEvent(JSON.stringify({ type: "session.media", sfu: { url: "wss://sfu", gen: 3, room: "r" } }))).toBeUndefined();
	});
});

describe("act", () => {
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
		expect(browserChordCommands("enter")[0].params).toMatchObject({ type: "keyDown", key: "Enter", text: "\r", windowsVirtualKeyCode: 13 });
	});

	it("steps a drag at most 40 px at a time and ends on its point", () => {
		const steps = stepsBetween({ x: 0, y: 0 }, { x: 100, y: 0 });
		expect(steps).toEqual([{ x: 100 / 3, y: 0 }, { x: 200 / 3, y: 0 }, { x: 100, y: 0 }]);
	});
});
