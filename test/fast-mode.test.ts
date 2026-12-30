// bun test test/: ⚡ fast mode end to end. A stub voice-agent session and a stub Sense realtime
// session run the real controller on a bridge call against the call's real headless Chromium (needs a
// Chromium: Playwright's, or URUN_LIVE_CHROMIUM, and ffmpeg for the share's encoder), with a stub call
// page on the bridge. Sense's HTTP check answers yes, and the test speaks for its realtime session.
// ⚡ on keeps the call's one session and opens Sense beside it; the voice agent's delegations go to
// modules: one Sense fires runs at once; with none, the voice agent writes one (unheard), it joins
// Sense and runs, and the delegation hears its result. When the voice agent writes no module the call
// falls back to the planner: a stub s2s-fastmode session streams programs and replays `act` and
// `overlay` calls.
import { afterAll, beforeAll, describe, expect, it, setSystemTime } from "bun:test";
import type { Server, ServerWebSocket } from "bun";

import { type BrowserTab, browserChordCommands, parseAct, runBrowserAct, stepsBetween } from "../src/act";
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

/** The module the voice agent writes for "star it and search": three dom steps on the fixture. */
const STAR_MODULE = [
	"```module",
	"name: star_and_search",
	"ask: Is the caller asking to star the page and search?",
	`step("star", until="Is Star pressed?", do=lambda: dom.click("button", "Star"))`,
	`step("search", until="Does Search show 'fast loop'?", do=lambda: dom.fill("textbox", "Search", "fast loop"))`,
	`step("show", until="Does the page say 'Results ready'?", do=lambda: dom.click("button", "Show"))`,
	"done()",
	"```",
].join("\n");

const chrome = findChromium();

describe.skipIf(!chrome)("fast mode against a stub session and the call's Chromium", () => {
	const session = new Inbox();
	const page = new Inbox();
	let sessionSocket: ServerWebSocket<unknown> | undefined;
	/** Sense's realtime session (the front door), and what the call sent it. */
	let senseSocket: ServerWebSocket<unknown> | undefined;
	const sense = new Inbox();
	/** Sense sessions the call opened and closed. */
	let senseOpened = 0;
	let senseClosed = 0;
	/** The URL of each Sense dial, and the id of the latest voice session the stub started. */
	const senseDials: URL[] = [];
	let voiceId = "";
	let pageSocket: ServerWebSocket<unknown> | undefined;
	let server: Server<unknown>;
	let bridge: Server<unknown>;
	const notices = new Inbox();
	/** The `until`s Sense was asked, in order. */
	const sensed: string[] = [];
	/** PCM frames the page received (tag 0, or untagged PCM of a zero first sample). */
	let pageAudio = 0;
	/** Turns the coding agent was handed. */
	const agentTurns: string[] = [];
	const controller = new LiveController(
		{
			events: { emit() {} },
			sendUserMessage: async (text: string) => {
				agentTurns.push(text);
			},
			sendMessage() {},
		} as never,
		{ fastMode: true },
	);
	let tab: { evaluate(expression: string): Promise<unknown> };
	let callSeq = 0;

	/** The stub planner session calls `name` on the client and resolves with its parsed output. */
	async function call(name: string, args: Frame): Promise<Frame> {
		const callId = `call_${++callSeq}`;
		const from = session.frames.length;
		sessionSocket?.send(JSON.stringify({ type: "response.function_call_arguments.done", call_id: callId, name, arguments: JSON.stringify(args) }));
		const answer = await session.next(frame => (frame.item as Frame | undefined)?.call_id === callId, from);
		return JSON.parse((answer.item as Frame).output as string);
	}

	const send = (frame: Frame): void => {
		sessionSocket?.send(JSON.stringify(frame));
	};
	/** The caller says `words` and the voice agent delegates them. */
	const delegate = (words: string, id: string): void => {
		send({ type: "session.input_transcript.delta", delta: words });
		send({ type: "session.delegation.created", delegation: { id } });
	};
	/** The voice agent's reply, delta by delta, with a chunk of audio after each. */
	const reply = (text: string): void => {
		const pcm = Buffer.alloc(960, 1).toString("base64");
		for (const delta of text.match(/[\s\S]{1,24}/g) ?? []) {
			send({ type: "session.output_transcript.delta", delta });
			send({ type: "session.output_audio.delta", delta: pcm });
		}
	};
	/** What the voice agent was told for delegation `id`. */
	const answerTo = (id: string, from = 0): Promise<Frame> => session.next(frame => frame.type === "session.commentary.append" && frame.delegation_id === id, from);
	/**
	 * One Sense wave at one media time: the route's decision line, then one per registered question (P(true) by
	 * name; every question must be answered, and those not in `ps` are false). The next wave's first line closes it.
	 */
	const wave = (t_ms: number, ps: Record<string, number>, route = "self"): string =>
		[{ id: "route", choice: route, confidence: 0.9 }]
			.concat(
				Object.entries({ user_speaking: 0.1, star_and_search: 0.1, fly: 0.1, drag_star: 0.1, ...ps }).map(([id, p]) => ({
					id,
					choice: String(p > 0.5),
					confidence: 0.9,
					probabilities: { true: p, false: 1 - p },
				})),
			)
			.map(line => `${JSON.stringify({ event: "sense.decision", ...line, t_ms })}\n`)
			.join("");
	const toggle = async (on: boolean): Promise<void> => {
		const from = page.frames.length;
		pageSocket?.send(JSON.stringify({ type: "fast", on }));
		expect(await page.next(frame => frame.type === "fast", from)).toEqual({ type: "fast", on });
	};
	const starts = (): number => session.frames.filter(frame => frame.type === "session.start").length;
	const thinking = (): Frame[] => session.frames.filter(frame => frame.type === "session.thinking.append");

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
				if (data === "sense") senseDials.push(new URL(request.url));
				return srv.upgrade(request, { data }) ? undefined : new Response("no", { status: 400 });
			},
			websocket: {
				open(ws) {
					if (ws.data === "sense") {
						senseSocket = ws;
						senseOpened += 1;
					} else sessionSocket = ws;
				},
				message(ws, message) {
					const frame = JSON.parse(String(message)) as Frame;
					if (ws.data === "sense") return sense.push(frame);
					session.push(frame);
					if (frame.type === "session.start") {
						voiceId = `sess_stub_${session.frames.filter(f => f.type === "session.start").length}`;
						ws.send(JSON.stringify({ type: "session.started", session: { id: voiceId } }));
					}
				},
				close(ws) {
					if (ws.data === "sense") senseClosed += 1;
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

	it("off: session.start carries no fast field, the page hears fast off, and a delegation is a coding-agent turn", async () => {
		const start = session.frames.find(frame => frame.type === "session.start");
		expect(start?.session).not.toHaveProperty("fast");
		expect(await page.next(frame => frame.type === "fast")).toEqual({ type: "fast", on: false });
		delegate("open the docs", "d0");
		const deadline = Date.now() + 5_000;
		while (agentTurns.length === 0 && Date.now() < deadline) await Bun.sleep(20);
		expect(agentTurns).toHaveLength(1);
		expect(senseOpened).toBe(0);
	});

	it("⚡ on keeps the call's one session, opens Sense with user_speaking, and the mic reaches both", async () => {
		const before = starts();
		await toggle(true);
		expect(starts()).toBe(before);
		const update = await sense.next(frame => frame.type === "session.update");
		expect(Object.keys(JSON.parse(String((update?.session as Frame).instructions)).questions)).toEqual(["route", "user_speaking"]);
		const from = session.frames.length;
		// 20 ms of untagged mic PCM from the call page.
		const mic = Buffer.alloc(960, 7);
		pageSocket?.send(mic);
		await sense.next(frame => frame.type === "input_audio_buffer.append");
		await sense.next(frame => frame.type === "response.create");
		// The voice agent hears the caller too.
		expect((await session.next(frame => frame.type === "session.input_audio.append", from)).audio).toBe(mic.toString("base64"));
		// The hub bills a Sense session that names the call's voice session nothing.
		expect(senseDials.at(-1)?.searchParams.get("voice_session")).toBe(voiceId);
	});

	it("with no module fired the voice agent writes one, unheard; it joins Sense and runs on the tab, and answers the delegation", async () => {
		const sessionFrom = session.frames.length;
		const senseFrom = sense.frames.length;
		delegate("star it and search for fast loop", "d1");
		const ask = await session.next(frame => frame.type === "session.thinking.append", sessionFrom);
		expect(ask.delegation_id).toBeNull();
		expect(String(ask.content)).toStartWith("[⚡ write a module]");
		expect(String(ask.content)).toContain("fast fixture; links and buttons: ");
		expect(String(ask.content)).toEndWith('"star it and search for fast loop"');
		const pageFrom = page.frames.length;
		const audioFrom = pageAudio;
		reply(STAR_MODULE);
		expect((await answerTo("d1", sessionFrom)).content).toBe("Done.");
		expect(await tab.evaluate("[document.querySelector('#star').getAttribute('aria-pressed'), document.querySelector('#q').value, document.body.innerText.includes('Results ready')]")).toEqual([
			"true",
			"fast loop",
			true,
		]);
		// The page confirmed every step; Sense only checked the last one at done().
		expect(sensed).toEqual(["Does the page say 'Results ready'?"]);
		// The caller never heard or saw the module.
		expect(pageAudio).toBe(audioFrom);
		expect(page.frames.slice(pageFrom).filter(frame => frame.type === "transcript" && frame.who === "bot")).toEqual([]);
		// It joined the live Sense session.
		const update = await sense.next(frame => frame.type === "session.update", senseFrom);
		expect(Object.keys(JSON.parse(String((update.session as Frame).instructions)).questions)).toEqual(["route", "user_speaking", "star_and_search"]);
		expect(agentTurns).toHaveLength(1);
	}, 30_000);

	it("a module whose program fails answers the delegation with why", async () => {
		const from = session.frames.length;
		delegate("fly", "d2");
		await session.next(frame => frame.type === "session.thinking.append", from);
		reply('```module\nname: fly\nask: Is the caller asking to fly?\nstep("fly", until="Is it flying?", do=lambda: fly())\ndone()\n```');
		expect(String((await answerTo("d2", from)).content)).toStartWith('That did not work: step "program" did not work: the line did not parse');
	}, 30_000);

	it("the caller taking control stops the running step and tells the session; the delegation hears why", async () => {
		const from = session.frames.length;
		const noticed = notices.frames.length;
		delegate("drag the star away", "d3");
		await session.next(frame => frame.type === "session.thinking.append", from);
		// Dexter stays queued, so the step waits for it until the caller takes control.
		reply('```module\nname: drag_star\nask: Is the caller asking to drag the star?\nstep("drag", until="Is Star moved?", do=lambda: dexter("Drag the Star button down"))\ndone()\n```');
		await notices.next(frame => frame.text === "uRun Live fast mode: module drag_star runs.", noticed);
		pageSocket?.send(JSON.stringify({ type: "control", human: true }));
		const preempt = await session.next(frame => frame.type === "session.user_preempt", from);
		expect(typeof preempt.at).toBe("number");
		expect(String((await answerTo("d3", from)).content)).toMatch(/^That did not work: .*preempted by the user/);
		pageSocket?.send(JSON.stringify({ type: "control", human: false }));
		await page.next(frame => frame.type === "control" && frame.human === false, page.frames.length - 1);
	}, 30_000);

	it("the caller asking again: Sense fires the module, and the delegation needs no new one", async () => {
		const noticed = notices.frames.length;
		const asked = thinking().length;
		// Sense's turn after the module joined it (setQuestions cancels the open one), on the caller's mic.
		const joined = sense.frames.findLastIndex(frame => frame.type === "session.update");
		pageSocket?.send(Buffer.alloc(960, 7));
		await sense.next(frame => frame.type === "response.create", joined);
		// A new utterance: the caller is quiet, then two waves say yes.
		const yes = { user_speaking: 0.9, star_and_search: 0.9 };
		senseSocket?.send(JSON.stringify({ type: "response.output_text.delta", delta: wave(10_000, { user_speaking: 0.1 }) + wave(10_080, yes) + wave(10_160, yes) + wave(10_240, yes) }));
		await notices.next(frame => frame.text === "uRun Live fast mode: module star_and_search runs.", noticed);
		const from = session.frames.length;
		delegate("star it and search for fast loop", "d4");
		expect((await answerTo("d4", from)).content).toBe("Done.");
		expect(thinking()).toHaveLength(asked);
	}, 30_000);

	it("⚡ off closes Sense and keeps the session; ⚡ on again opens a new Sense with the call's modules", async () => {
		const before = starts();
		await toggle(false);
		const deadline = Date.now() + 5_000;
		while (senseClosed < senseOpened && Date.now() < deadline) await Bun.sleep(20);
		expect(senseClosed).toBe(senseOpened);
		const senseFrom = sense.frames.length;
		await toggle(true);
		// Sense opens with every module the voice agent wrote this call.
		const update = await sense.next(frame => frame.type === "session.update" && Object.keys(JSON.parse(String((frame.session as Frame).instructions)).questions).length === 5, senseFrom);
		expect(Object.keys(JSON.parse(String((update.session as Frame).instructions)).questions)).toEqual(["route", "user_speaking", "star_and_search", "fly", "drag_star"]);
		await toggle(false);
		expect(starts()).toBe(before);
		expect(notices.frames.filter(notice => /error/i.test(String(notice.text)))).toEqual([]);
	});

	it("a voice pick moves ⚡ to a Sense session that names the new voice session", async () => {
		const opened = sense.frames.length;
		await toggle(true);
		const named = voiceId;
		// The first Sense is up before the pick, so what follows `from` is the change.
		await sense.next(frame => frame.type === "session.update", opened);
		expect(senseDials.at(-1)?.searchParams.get("voice_session")).toBe(named);
		const from = sense.frames.length;
		await controller.setVoice("Cole");
		expect(voiceId).not.toBe(named);
		// The call stays on the voice agent: the planner is only for a request no module does.
		expect((session.frames.findLast(frame => frame.type === "session.start")?.session as Frame).model).not.toBe("s2s-fastmode");
		// The new Sense opens (its question set) and the one that named the old session ends.
		await sense.next(frame => frame.type === "urun.session.end", from);
		await sense.next(frame => frame.type === "session.update", from);
		expect(senseDials.at(-1)?.searchParams.get("voice_session")).toBe(voiceId);
		await toggle(false);
	});

	it("with no valid module from the voice agent, the call falls back to the planner: the s2s-fastmode session takes the request and the mic", async () => {
		const noticed = notices.frames.length;
		await toggle(true);
		const startsBefore = starts();
		const from = session.frames.length;
		delegate("do something no module does", "d5");
		await session.next(frame => frame.type === "session.thinking.append", from);
		reply("```module\nname: nothing\n```");
		await notices.next(frame => String(frame.text).includes("the module has no ask; the planner takes"), noticed);
		const start = await session.next(frame => frame.type === "session.start" && (frame.session as Frame).model === "s2s-fastmode", from);
		expect(starts()).toBe(startsBefore + 1);
		expect(start.session).toMatchObject({ fast: { on: true }, turn_detection: { type: "pass_through" } });
		expect(((start.session as Frame).instructions as string).startsWith("OUTPUT CONTRACT.")).toBe(true);
		// The planner is handed the time and the request, as text.
		const item = await session.next(frame => (frame.item as Frame | undefined)?.content !== undefined && JSON.stringify(frame.item).includes("do something no module does"), from);
		expect(item.type).toBe("conversation.item.create");
		sensed.length = 0;
	}, 30_000);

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
		senseSocket?.send(JSON.stringify({ type: "response.output_text.delta", delta: wave(0, { user_speaking: 0.9 }, "voice_agent") + wave(80, { user_speaking: 0.9 }, "voice_agent") + wave(160, { user_speaking: 0.9 }, "voice_agent") }));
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
		// The previous test's last click is still being reported by Chromium: match this act's frame by its point.
		expect(await page.next(frame => frame.type === "pointer" && frame.x === button.x / 1920, clickFrom)).toEqual({ type: "pointer", x: button.x / 1920, y: button.y / 1080, click: true });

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

	it("navigate loads the url with Page.navigate and returns once the new page has loaded; fails with Chromium's reason", async () => {
		const signal = new AbortController().signal;
		/** The shown tab: answers Page.navigate with `errorText` when given; the new page reports loaded on the second poll. */
		const stubTab = (errorText?: string) => {
			const sent: [string, Record<string, unknown>][] = [];
			let polls = 0;
			const shown: BrowserTab & { sent: typeof sent } = {
				sent,
				viewport: { width: 1920, height: 1080 },
				send: async (method, params) => {
					sent.push([method, params]);
					if (method === "Page.navigate") return { frameId: "f", ...(errorText ? { errorText } : {}) };
					if (String(params.expression).startsWith("!window")) return { result: { value: ++polls < 2 ? false : "complete" } };
					return {};
				},
			};
			return shown;
		};
		const shown = stubTab();
		await runBrowserAct(shown, { kind: "navigate", url: "https://example.com/" }, signal);
		expect(shown.sent.map(([method]) => method)).toEqual(["Runtime.evaluate", "Page.navigate", "Runtime.evaluate", "Runtime.evaluate"]);
		expect(shown.sent[1]).toEqual(["Page.navigate", { url: "https://example.com/" }]);
		expect(runBrowserAct(stubTab("net::ERR_NAME_NOT_RESOLVED"), { kind: "navigate", url: "https://nowhere.invalid/" }, signal)).rejects.toThrow("navigate to https://nowhere.invalid/ failed: net::ERR_NAME_NOT_RESOLVED");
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
