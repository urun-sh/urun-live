/**
 * `/urun-live join <link>`: the bot in someone else's meeting. A browser in a uRun sandbox
 * (room-browser.ts) joins the meeting as a guest through the link's driver, then the voice call starts
 * as a bridge call whose host is this room, on a loopback socket: the meeting's audio is the call's
 * mic and the call's voice is the page's microphone (page-media.ts). Until the room asks for video,
 * bridge frames are untagged PCM16 24 kHz both ways (bridge-audio.ts).
 *
 * A call host that asked for the join (Orca) may hand a relay socket: the room sends it its own
 * `status` lines and every text frame the call sends (transcript, ended), never audio, so the host can
 * post the call's words where it was asked; `stop` from the relay leaves.
 */
import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { CdpTab } from "./cdp";
import type { JoinDriver } from "./driver";
import { EARS_BINDING, FLUSH, PAGE_MEDIA_SCRIPT, SPEAK, STATS } from "./page-media";
import { MEDIA_ASK, PageVideo, pageVideoScript, TAG_PCM } from "./page-video";
import { browserImage, type MeetingBrowser, RoomBrowser } from "./room-browser";

/** The bot's voice heard this recently before the caller's words is a reply being cut. */
const BARGE_IN_WINDOW_MS = 10_000;
const WATCH_MS = 5_000;
const RELAY_OPEN_MS = 10_000;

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
}

async function sandboxBrowser(apiKey: string, agentDir: string, say: (line: string) => void): Promise<MeetingBrowser> {
	return RoomBrowser.launch(apiKey, await browserImage(apiKey, agentDir, say));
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
	#tab: CdpTab | undefined;
	#server: ReturnType<typeof Bun.serve> | undefined;
	#bridge: Bridge | undefined;
	#relay: WebSocket | undefined;
	#lastBotAudioAt = 0;
	#video: PageVideo | undefined;
	/** The call acked the room's `media` ask: its binary frames carry a tag byte. */
	#tagged = false;
	#cleaning: Promise<void> | undefined;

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
		const browser = await (options.openBrowser?.(say) ?? sandboxBrowser(options.apiKey, options.agentDir, say));
		if (this.#cleaning) {
			// Left while the sandbox was starting: the cleanup ran without it.
			await browser.close();
			return "cancelled";
		}
		this.#browser = browser;
		void browser.exited.then(why => this.leave(`the meeting browser ${why}`));
		const tab = await CdpTab.open(browser.cdp);
		this.#tab = tab;
		const { userAgent } = await browser.cdp.send<{ userAgent: string }>("Browser.getVersion");
		await tab.send("Emulation.setUserAgentOverride", { userAgent: userAgent.replace("HeadlessChrome", "Chrome"), acceptLanguage: "en-US" });
		await tab.send("Page.enable");
		await tab.send("Runtime.enable");
		await tab.send("Runtime.addBinding", { name: EARS_BINDING });
		await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: PAGE_MEDIA_SCRIPT });
		await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: pageVideoScript(options.name) });
		this.#video = new PageVideo(tab, driver, line => this.options.log(`${this.label}: ${line}`));
		tab.on("Runtime.bindingCalled", params => {
			if (params.name === EARS_BINDING) this.#bridge?.sendBinary(Buffer.from(String(params.payload), "base64"));
		});

		this.state = "joining";
		this.#say(`joining ${this.label} as ${options.name}`);
		const joined = await driver.join(tab, options.url, options.name, text => this.#say(text), this.#abort.signal);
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
				},
				message: (_socket, message) => this.#fromCall(message),
				close: () => void this.leave("the call ended"),
			},
		});
		await options.startCall(`ws://127.0.0.1:${this.#server.port}/bridge/${nonce}`, driver.label);
		if (this.#abort.signal.aborted) return "cancelled";
		this.state = "live";
		this.#say(`I'm in the meeting and listening (${Math.round((Date.now() - this.startedAt) / 1000)} s after the ask).`);
		return await this.#watch(tab, browser);
	}

	#fromCall(message: string | Buffer): void {
		if (typeof message !== "string") {
			this.#binaryFromCall(message);
			return;
		}
		if (this.#relay?.readyState === WebSocket.OPEN) this.#relay.send(message);
		const frame = parseFrame(message);
		if (!frame) return;
		if (frame.type === "transcript" && frame.who === "you" && Date.now() - this.#lastBotAudioAt < BARGE_IN_WINDOW_MS) {
			this.#lastBotAudioAt = 0;
			void this.#tab
				?.evaluate<number>(`window.${FLUSH}()`)
				.then(ms => ms > 0 && this.options.log(`${this.label}: barge-in cut ${ms} ms`))
				.catch(() => {});
		} else if (frame.type === "ended") {
			void this.leave(`the call ended: ${String(frame.reason ?? "")}`);
		} else if (frame.type === "media" && frame.video === "h264") {
			// The call's ack: its binary frames carry a tag byte from here on.
			this.#tagged = true;
		} else {
			this.#video?.fromCall(frame);
		}
	}

	/** One binary frame from the call: PCM for the page's mouth, or (tagged) an access unit for its camera or screen. */
	#binaryFromCall(message: Buffer): void {
		const tag = this.#tagged ? message[0] : TAG_PCM;
		const payload = this.#tagged ? message.subarray(1) : message;
		if (payload.length === 0) return;
		if (tag !== TAG_PCM) {
			this.#video?.push(tag, payload);
			return;
		}
		this.#lastBotAudioAt = Date.now();
		void this.#tab?.evaluate(`window.${SPEAK}(${JSON.stringify(payload.toString("base64"))})`).catch(() => {});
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

	async #watch(tab: CdpTab, browser: MeetingBrowser): Promise<string> {
		let measured = false;
		while (this.state === "live") {
			const tick = Promise.withResolvers<void>();
			const timer = setTimeout(tick.resolve, WATCH_MS);
			this.#abort.signal.addEventListener("abort", () => tick.resolve(), { once: true });
			await tick.promise;
			clearTimeout(timer);
			if (this.state !== "live") break;
			const gone = await this.options.driver.gone(tab);
			if (gone) return gone;
			if (!measured && Date.now() - this.startedAt > 30_000) {
				measured = true;
				const stats = await tab.evaluate<unknown>(`window.${STATS}()`).catch(() => null);
				const rss = await browser.rss().catch(() => "?");
				const here = Math.round(process.memoryUsage().rss / 2 ** 20);
				this.options.log(`${this.label}: browser RSS ${rss}; this process ${here} MiB; page ${JSON.stringify(stats)}`);
			}
		}
		return "left the meeting";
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
			if (this.#bridge && this.#bridge.readyState === WebSocket.OPEN) this.#bridge.send(JSON.stringify({ type: "stop" }));
			if (this.#tab && (wasLive || this.#browser)) await this.options.driver.leave(this.#tab).catch(() => {});
			await this.#browser?.close();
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
