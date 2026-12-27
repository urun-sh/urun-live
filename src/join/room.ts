/**
 * `/urun-live join <link>`: the bot in someone else's meeting. A browser in a uRun sandbox
 * (room-browser.ts) joins the meeting as a guest through the link's driver, then the voice call starts
 * as a bridge call whose host is this room, on a loopback socket: the meeting's audio is the call's
 * mic and the call's voice is the page's microphone (page-media.ts). The room asks the call for video
 * as the bridge opens; until the call acks, bridge frames are untagged PCM16 24 kHz both ways
 * (bridge-audio.ts), then tagged: the call's avatar is the bot's camera and its shared screen is
 * presented (page-video.ts).
 *
 * A call host that asked for the join (Orca) may hand a relay socket: the room sends it its own
 * `status` lines and every text frame the call sends (transcript, ended), never audio, so the host can
 * post the call's words where it was asked; `stop` from the relay leaves.
 *
 * The call hears `meeting {url}` once it connects. The meeting's own chat, where the driver can read
 * it: each message someone else posts goes to the call as `meeting-chat {from, text, at}` (a turn,
 * marked as chat) and to the relay with `self: false`. The call's `meeting-chat-send {id, text}`
 * posts through the driver and is answered `meeting-chat-sent {id, ok, detail?}`; what went out
 * goes to the relay as `meeting-chat` with `self: true`.
 */
import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { Page } from "playwright-core";
import type { ChatSendOutcome, JoinDriver } from "./driver";
import { EARS_BINDING, FLUSH, PAGE_MEDIA_SCRIPT, SPEAK, STATS } from "./page-media";
import { MEDIA_ASK, PageVideo } from "./page-video";
import { browserImage, type MeetingBrowser, RoomBrowser } from "./room-browser";
import { STEALTH_SCRIPT } from "./stealth";
import { tailnetKey } from "./tailnet";
import { setX11Runner } from "./vexa/googlemeet/humanized/x11Input";
import { createScreenShare } from "./vexa/screen-share";

/** The bot's voice heard this recently before the caller's words is a reply being cut. */
const BARGE_IN_WINDOW_MS = 10_000;
/** When the room logs the browser's memory and the page's audio counters, once. */
const MEASURE_AFTER_MS = 30_000;
const RELAY_OPEN_MS = 10_000;
/** How long the bot stays in a call everyone else has left. */
const ALONE_LEAVE_MS = 60_000;
/** How often the room counts who else is in the call, at most. */
const COMPANY_POLL_MS = 5_000;

export type RoomState = "starting" | "joining" | "live" | "leaving" | "ended";

export interface RoomOptions {
	driver: JoinDriver;
	/** The link as the driver normalised it. */
	url: string;
	/** The name the bot asks to join under. */
	name: string;
	apiKey: string;
	agentDir: string;
	/** A call host's socket to relay the call's text frames to. */
	relay?: string;
	/** Starts the voice call on the room's bridge. */
	startCall(bridgeUrl: string, by: string): Promise<void>;
	log(line: string): void;
	onEnd(room: JoinRoom, reason: string): void;
	/** The meeting browser; a sandboxed Chromium from the baked image by default. */
	openBrowser?: (say: (line: string) => void) => Promise<MeetingBrowser>;
	/** Where the join layer's checkpoint screenshots go (PNG bytes); dropped by default. */
	onCheckpoint?: (name: string, png: Buffer) => void;
	/** The join layer's own step-by-step lines; dropped by default (`log` hears the room's). */
	trace?: (line: string) => void;
	/** How long the bot stays once everyone else has left; ALONE_LEAVE_MS by default. */
	aloneLeaveMs?: number;
}

async function sandboxBrowser(apiKey: string, agentDir: string, url: string, say: (line: string) => void): Promise<MeetingBrowser> {
	const tailnet = tailnetKey(url);
	return RoomBrowser.launch(apiKey, await browserImage(apiKey, agentDir, say), tailnet);
}

type Bridge = ServerWebSocket<undefined>;

/** A JSON text frame's object, or undefined for anything else. */
function parseFrame(text: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(text);
		return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

export class JoinRoom {
	state: RoomState = "starting";
	readonly startedAt = Date.now();
	readonly #abort = new AbortController();
	#browser: MeetingBrowser | undefined;
	#page: Page | undefined;
	#server: ReturnType<typeof Bun.serve> | undefined;
	#bridge: Bridge | undefined;
	#relay: WebSocket | undefined;
	#lastBotAudioAt = 0;
	#video: PageVideo | undefined;
	#cleaning: Promise<void> | undefined;
	#stopChat: (() => void) | undefined;
	/** Chat posts run one at a time: each types into the same field. */
	#chatPosts: Promise<void> = Promise.resolve();

	constructor(readonly options: RoomOptions) {}

	get label(): string {
		return `${this.options.driver.label} ${this.options.url}`;
	}

	/** Joins and runs the meeting until it ends; never rejects. */
	async run(): Promise<void> {
		let reason = "the meeting ended";
		try {
			reason = await this.#run();
		} catch (error) {
			reason = `I couldn't stay in the meeting: ${error instanceof Error ? error.message : String(error)}`;
			this.#say(reason);
		} finally {
			await this.#cleanup(reason);
		}
	}

	/** Hangs up: leaves the meeting, ends the call and closes the browser. */
	leave(reason: string): Promise<void> {
		if (this.state !== "leaving" && this.state !== "ended") this.options.log(`${this.label}: leaving (${reason})`);
		return this.#cleanup(reason);
	}

	async #run(): Promise<string> {
		const { driver, ...options } = this.options;
		if (options.relay) await this.#openRelay(options.relay);
		const say = (line: string) => this.#say(line);
		const browser = await (options.openBrowser?.(say) ?? sandboxBrowser(options.apiKey, options.agentDir, options.url, say));
		if (this.#cleaning) {
			// Left while the sandbox was starting: the cleanup ran without it.
			await browser.close();
			return "cancelled";
		}
		this.#browser = browser;
		void browser.exited.then(why => this.leave(`the meeting browser ${why}`));
		// The humanized input's xdotool runs on the browser's display, in its sandbox. One room per process.
		setX11Runner(argv => browser.x11(argv));
		const page = await browser.open();
		this.#page = page;
		// Headed Chromium's own user agent and client hints: an override would blank its brands, itself a tell.
		await page.exposeBinding(EARS_BINDING, (_source, payload: string) => this.#bridge?.sendBinary(Buffer.from(payload, "base64")));
		await page.addInitScript(STEALTH_SCRIPT);
		await page.addInitScript(PAGE_MEDIA_SCRIPT);
		await PageVideo.install(page, options.name);
		const log = (line: string) => this.options.log(`${this.label}: ${line}`);
		const presents = driver.platform === "google_meet" || driver.platform === "teams" ? driver.platform : undefined;
		this.#video = new PageVideo(page, presents ? createScreenShare(page, presents, log) : null, log);

		this.state = "joining";
		this.#say(`joining ${this.label} as ${options.name}`);
		const joined = await driver.join(page, {
			url: options.url,
			name: options.name,
			onStatus: text => this.#say(text),
			log: line => this.options.trace?.(line),
			onCheckpoint: async (shotPage, name) => {
				if (options.onCheckpoint) options.onCheckpoint(name, await shotPage.screenshot());
			},
		});
		if (joined.outcome !== "admitted") return `I didn't get into the meeting (${joined.outcome}): ${joined.detail}`;
		if (this.#cleaning) return "cancelled";
		this.options.log(`${this.label}: admitted after ${joined.ms} ms`);
		void this.#video.startCamera();

		const nonce = randomBytes(16).toString("hex");
		this.#server = Bun.serve<undefined, never>({
			hostname: "127.0.0.1",
			port: 0,
			fetch: (request, server) => {
				if (new URL(request.url).pathname !== `/bridge/${nonce}` || this.#bridge) return new Response("not found", { status: 404 });
				return server.upgrade(request) ? undefined : new Response("upgrade required", { status: 426 });
			},
			websocket: {
				open: socket => {
					this.#bridge = socket;
					socket.send(MEDIA_ASK);
					socket.send(JSON.stringify({ type: "meeting", url: options.url }));
				},
				message: (_socket, message) => this.#fromCall(message),
				close: () => void this.leave("the call ended"),
			},
		});
		await options.startCall(`ws://127.0.0.1:${this.#server.port}/bridge/${nonce}`, driver.label);
		if (this.#abort.signal.aborted) return "cancelled";
		this.state = "live";
		this.#say(`I'm in the meeting and listening (${Math.round((Date.now() - this.startedAt) / 1000)} s after the ask).`);
		await this.#readChat(page);
		return await this.#watch(page, browser);
	}

	/** Others' meeting chat messages go to the call (a turn, marked as chat) and to the relay. */
	async #readChat(page: Page): Promise<void> {
		const { driver, name } = this.options;
		if (!driver.readChat) return;
		const stop = await driver
			.readChat(page, name, message => {
				this.options.log(`${this.label}: chat ${message.from}: ${message.text.slice(0, 120)}`);
				const frame = { type: "meeting-chat", ...message };
				this.#bridge?.send(JSON.stringify(frame));
				if (this.#relay?.readyState === WebSocket.OPEN) this.#relay.send(JSON.stringify({ ...frame, self: false }));
			})
			.catch((error: unknown) => {
				this.#say(`I can't read the meeting chat: ${error instanceof Error ? error.message : String(error)}`);
				return undefined;
			});
		// Left while the chat watch was starting: the cleanup ran without it.
		if (this.#cleaning) stop?.();
		else this.#stopChat = stop;
	}

	/** The call asked to post in the meeting chat: post, show the relay what went out, answer `meeting-chat-sent`. */
	async #postChat(id: string, text: string): Promise<void> {
		const { driver, name } = this.options;
		const page = this.#page;
		let result: ChatSendOutcome;
		if (!driver.sendChat) result = { outcome: "failed", detail: `${driver.label} has no chat I can post in` };
		else if (!page || this.state !== "live") result = { outcome: "failed", detail: "I'm not in the meeting" };
		else result = await driver.sendChat(page, text).catch((error: unknown) => ({ outcome: "failed" as const, detail: error instanceof Error ? error.message : String(error) }));
		if (result.outcome === "failed") {
			this.options.log(`${this.label}: chat post failed: ${result.detail}`);
			this.#bridge?.send(JSON.stringify({ type: "meeting-chat-sent", id, ok: false, detail: result.detail }));
			return;
		}
		if (this.#relay?.readyState === WebSocket.OPEN) this.#relay.send(JSON.stringify({ type: "meeting-chat", from: name, text, at: Date.now(), self: true }));
		this.#bridge?.send(JSON.stringify({ type: "meeting-chat-sent", id, ok: true }));
	}

	#fromCall(message: string | Buffer): void {
		if (typeof message !== "string") {
			this.#video?.fromCallBinary(message, pcm => {
				this.#lastBotAudioAt = Date.now();
				void this.#page?.evaluate(`window.${SPEAK}(${JSON.stringify(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString("base64"))})`).catch(() => {});
			});
			return;
		}
		if (this.#relay?.readyState === WebSocket.OPEN) this.#relay.send(message);
		const frame = parseFrame(message);
		if (!frame) return;
		if (frame.type === "transcript" && frame.who === "you" && Date.now() - this.#lastBotAudioAt < BARGE_IN_WINDOW_MS) {
			this.#lastBotAudioAt = 0;
			void this.#page
				?.evaluate<number>(`window.${FLUSH}()`)
				.then(ms => ms > 0 && this.options.log(`${this.label}: barge-in cut ${ms} ms`))
				.catch(() => {});
		} else if (frame.type === "meeting-chat-send") {
			const { id, text } = frame;
			if (typeof id === "string" && typeof text === "string") this.#chatPosts = this.#chatPosts.then(() => this.#postChat(id, text));
		} else if (frame.type === "ended") {
			void this.leave(`the call ended: ${String(frame.reason ?? "")}`);
		} else {
			this.#video?.fromCall(frame);
		}
	}

	async #openRelay(url: string): Promise<void> {
		const relay = new WebSocket(url);
		relay.binaryType = "arraybuffer";
		const opened = Promise.withResolvers<void>();
		const timer = setTimeout(() => opened.reject(new Error("the call host's relay did not open")), RELAY_OPEN_MS);
		relay.onopen = () => opened.resolve();
		relay.onerror = () => opened.reject(new Error("the call host's relay refused the room"));
		relay.onmessage = event => {
			if (typeof event.data === "string" && parseFrame(event.data)?.type === "stop") void this.leave("asked to leave");
		};
		// The host gone means no thread for the words; the bot stays in the meeting until told to leave.
		relay.onclose = () => this.options.log(`${this.label}: the call host's relay closed`);
		try {
			await opened.promise;
		} finally {
			clearTimeout(timer);
		}
		this.#relay = relay;
	}

	async #watch(page: Page, browser: MeetingBrowser): Promise<string> {
		const gone = Promise.withResolvers<string>();
		const stop = this.options.driver.watch(page, why => gone.resolve(why));
		const stopCompany = this.#watchCompany(page, why => gone.resolve(why));
		this.#abort.signal.addEventListener("abort", () => gone.resolve("left the meeting"), { once: true });
		const measure = setTimeout(async () => {
			const stats = await page.evaluate<unknown>(`window.${STATS}()`).catch(() => null);
			const rss = await browser.rss().catch(() => "?");
			const here = Math.round(process.memoryUsage().rss / 2 ** 20);
			this.options.log(`${this.label}: browser RSS ${rss}; this process ${here} MiB; page ${JSON.stringify(stats)}`);
		}, MEASURE_AFTER_MS);
		try {
			return await gone.promise;
		} finally {
			stop();
			stopCompany();
			clearTimeout(measure);
		}
	}

	/** Once someone else has been in the call, calls `onAlone` when nobody else has been in it for the
	 *  alone time; returns a stop. A call the bot joined before anyone else is not left: it is waiting. */
	#watchCompany(page: Page, onAlone: (why: string) => void): () => void {
		const { driver } = this.options;
		if (!driver.others) return () => {};
		const others = driver.others.bind(driver);
		const aloneLeaveMs = this.options.aloneLeaveMs ?? ALONE_LEAVE_MS;
		let hadCompany = false;
		let aloneSince: number | undefined;
		let counting = false;
		const timer = setInterval(async () => {
			if (counting) return;
			counting = true;
			const count = await others(page).catch(() => undefined);
			counting = false;
			if (count === undefined) return;
			if (count > 0) {
				if (aloneSince !== undefined) this.options.log(`${this.label}: ${count} back in the call; staying`);
				hadCompany = true;
				aloneSince = undefined;
			} else if (hadCompany && aloneSince === undefined) {
				aloneSince = Date.now();
				this.options.log(`${this.label}: everyone else left; leaving in ${Math.round(aloneLeaveMs / 1000)} s unless someone comes back`);
			} else if (aloneSince !== undefined && Date.now() - aloneSince >= aloneLeaveMs) {
				clearInterval(timer);
				onAlone(`everyone else left ${Math.round((Date.now() - aloneSince) / 1000)} s ago`);
			}
		}, Math.min(COMPANY_POLL_MS, aloneLeaveMs / 4));
		return () => clearInterval(timer);
	}

	#say(text: string): void {
		this.options.log(`${this.label}: ${text}`);
		if (this.#relay?.readyState === WebSocket.OPEN) this.#relay.send(JSON.stringify({ type: "status", text }));
	}

	#cleanup(reason: string): Promise<void> {
		this.#cleaning ??= (async () => {
			const wasLive = this.state === "live";
			this.state = "leaving";
			this.#abort.abort();
			this.#stopChat?.();
			if (this.#bridge && this.#bridge.readyState === WebSocket.OPEN) this.#bridge.send(JSON.stringify({ type: "stop" }));
			if (this.#page && (wasLive || this.#browser)) await this.options.driver.leave(this.#page).catch(() => {});
			await this.#browser?.close();
			if (this.#browser) setX11Runner(undefined);
			this.#server?.stop(true);
			if (this.#relay?.readyState === WebSocket.OPEN) {
				this.#relay.send(JSON.stringify({ type: "status", text: reason }));
				this.#relay.send(JSON.stringify({ type: "ended", reason }));
				this.#relay.close(1000);
			}
			this.state = "ended";
			this.options.log(`${this.label}: ended after ${Math.round((Date.now() - this.startedAt) / 1000)} s (${reason})`);
			this.options.onEnd(this, reason);
		})();
		return this.#cleaning;
	}
}
