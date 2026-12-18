/**
 * urun-live: talk to your omp / Pi coding agent by voice, powered by uRun's realtime API.
 *
 *   /urun-live key      paste your uRun API key (stored 0600 in the agent dir)
 *   /urun-live start    start a voice session (also ctrl+alt+u); /urun-live stop ends it
 *
 * Derived from the built-in `/live` module of oh-my-pi (MIT); it registers its own command and
 * shortcut and never touches the built-in `/live` or ctrl+l.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	agentDir as resolveAgentDir,
	clearKeyFile,
	clearPageLink,
	DEFAULT_BASE_URL,
	keyFilePath,
	liveWebSocketUrl,
	normalizeBaseUrl,
	pageLinkFile,
	readKeyFile,
	resolveCredentials,
	type UrunCredentials,
	writeKeyFile,
	writePageLink,
} from "./config";
import { CLIP_FRAMES, DEFAULT_AVATAR_LOOK } from "./avatar";
import { LiveController, lastAssistantText, messageText } from "./controller";
import { parseEditOp } from "./create/workspace";
import { composeLtxPrompt } from "./ltxDirector";
import { wireHome } from "./home/index";
import { driverFor, parseJoinArgs } from "./join/driver";
import { JoinRoom } from "./join/room";
import { bakeInBackground } from "./join/room-browser";
import { type PageHost, servePage } from "./page-host";

const COMMAND = "urun-live";
const SHORTCUT = "ctrl+alt+u";
const SUBCOMMANDS = ["start", "stop", "key", "status", "say", "play", "mute", "unmute", "headphones", "endpoint", "text", "bridge", "page", "join", "leave", "video", "avatar", "fast", "home"];

const USAGE = `Usage: /${COMMAND} <start|stop|key|status|say <text>|play <file>|mute|unmute|headphones [on|off]|endpoint [url|reset]|text|page|join <link>|leave|video [on|off|clip 65|121]|avatar [prompt|reset]|fast [on|off]|home [new|forget <fact>|remember <fact>]>
  key              paste your uRun API key (masked prompt; also: URUN_API_KEY env var)
  start            start a voice session with microphone and speaker
  text             start a session without audio devices (drive with say/play)
  bridge <ws-url> [by]  voice call whose audio comes from and goes to that socket (a call host's loopback bridge)
  page             open the call page in your browser (served from this machine): voice, avatar, camera, screen and chat
  join <link> [--name <name>]  join a meeting as a guest from a browser in a uRun sandbox and talk in it (Google Meet, Teams, Zoom, Jitsi)
  leave            leave the meeting /${COMMAND} join is in
  say <text>       type what you would say
  play <file>      stream an audio file as if spoken (needs ffmpeg)
  video on|off     the bot's LTX avatar video beside the voice call (same voice session); down the bridge, speaking in its own voice
  video clip 65|121  frames per avatar clip: 65 (default) starts speaking sooner, 121 runs longer shots
  avatar [prompt|reset]  show or set the avatar's look and scene (kept in the key file)
  fast [on|off]    ⚡ fast mode: Sense arms modules on the caller's words and their programs act on the shared screen; with no module that fits, a planner session takes the request
  home [new|forget <fact>|remember <fact>]  the agent's home (SOUL.md, MEMORY.md, skills): show it, start a fresh Home Chat, or forget or add a fact`;

/** Best effort: the link is in the notice too, for a machine with no browser opener. */
function openInBrowser(url: string): void {
	const command =
		process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url] : ["xdg-open", url];
	try {
		Bun.spawn(command, { stdio: ["ignore", "ignore", "ignore"] }).unref();
	} catch {
		// No opener on this machine.
	}
}

/** omp exposes its agent dir through the host package namespace; Pi has none and falls back to env/home. */
function hostAgentDir(pi: ExtensionAPI): string | undefined {
	const host: unknown = "pi" in pi ? pi.pi : undefined;
	if (typeof host !== "object" || host === null || !("getAgentDir" in host)) return undefined;
	const getAgentDir = host.getAgentDir;
	if (typeof getAgentDir !== "function") return undefined;
	const dir: unknown = getAgentDir();
	return typeof dir === "string" ? dir : undefined;
}

export default function urunLive(pi: ExtensionAPI): void {
	const controller = new LiveController(pi);
	const agentDir = hostAgentDir(pi);
	const home = wireHome(pi, { hostAgentDir: agentDir, callLabel: () => (controller.active ? "uRun Live call" : null) });
	try {
		const look = readKeyFile(keyFilePath(agentDir)).avatarLook;
		if (look) controller.setAvatarLook(look);
	} catch {
		// An unreadable key file is reported by the commands that need it.
	}

	function credentials(ctx: ExtensionContext): UrunCredentials | undefined {
		const found = resolveCredentials(agentDir);
		if (!found) ctx.ui.notify(`No uRun API key. Run /${COMMAND} key (or set URUN_API_KEY).`, "warning");
		// The meeting browser's snapshot takes minutes to bake: the first call bakes it, so a first join need not wait.
		else bakeInBackground(found.apiKey, resolveAgentDir(agentDir), message => ctx.ui.notify(message, "warning"));
		return found;
	}

	let room: JoinRoom | undefined;

	/** `/urun-live join <link>`: a browser in a uRun sandbox joins the meeting, then the call runs there. */
	async function join(ctx: ExtensionContext, text: string): Promise<void> {
		const args = parseJoinArgs(text);
		if (!args) {
			ctx.ui.notify(`Usage: /${COMMAND} join <meeting link> [--name <name>] [--relay <ws-url>]`, "info");
			return;
		}
		const target = driverFor(args.link);
		if ("refused" in target) {
			ctx.ui.notify(target.refused, "warning");
			return;
		}
		if (room) {
			ctx.ui.notify(`Already in ${room.label} (${room.state}); /${COMMAND} leave first.`, "warning");
			return;
		}
		const creds = credentials(ctx);
		if (!creds) return;
		if (controller.active) await controller.stop();
		const shots = process.env.URUN_LIVE_JOIN_SHOTS;
		const joining = new JoinRoom({
			driver: target.driver,
			url: target.url,
			name: args.name ?? "uRun Live",
			apiKey: creds.apiKey,
			agentDir: resolveAgentDir(agentDir),
			relay: args.relay,
			// URUN_LIVE_JOIN_SHOTS=<dir>: the join layer's checkpoint screenshots and trace, for a join that goes wrong.
			onCheckpoint: shots ? (name, png) => void Bun.write(`${shots}/${Date.now()}-${name}.png`, png).catch(() => {}) : undefined,
			trace: shots ? line => appendFileSync(`${shots}/join.log`, `${line}\n`) : undefined,
			startCall: (url, by) => controller.start(ctx, creds, { audio: false, bridge: { url, by } }),
			log: line => ctx.ui.notify(line, "info"),
			onEnd: ended => {
				if (room === ended) room = undefined;
			},
		});
		room = joining;
		void joining.run();
	}

	async function leave(reason: string): Promise<string> {
		if (!room) return "Not in a meeting.";
		const leaving = room;
		await leaving.leave(reason);
		return `Left ${leaving.label}.`;
	}

	async function start(ctx: ExtensionContext, audio: boolean): Promise<void> {
		const creds = credentials(ctx);
		if (!creds) return;
		try {
			await controller.start(ctx, creds, { audio });
			ctx.ui.notify(
				audio
					? `uRun Live connected (${controller.sessionId}). Speak; /${COMMAND} stop to end.`
					: `uRun Live connected in text mode (${controller.sessionId}). Use /${COMMAND} say <text>.`,
				"info",
			);
		} catch (error) {
			ctx.ui.notify(`uRun Live failed to start: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}

	/** A call host's voice call: the page's audio arrives over the loopback socket at `args[0]`. */
	async function bridge(ctx: ExtensionContext, args: string[]): Promise<void> {
		// Tolerate the contract's `<url>` notation being sent literally.
		const url = (args[0] ?? "").replace(/^<(.*)>$/, "$1");
		if (!/^wss?:\/\/[^\s/]+/.test(url)) {
			ctx.ui.notify(USAGE, "info");
			return;
		}
		const creds = credentials(ctx);
		if (!creds) return;
		const by = args.slice(1).join(" ") || undefined;
		try {
			await controller.start(ctx, creds, { audio: false, bridge: { url, by } });
			ctx.ui.notify(`uRun Live voice call${by ? ` with ${by}` : ""} (${controller.sessionId}).`, "info");
		} catch (error) {
			ctx.ui.notify(`uRun Live failed to start: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}

	let pageHost: PageHost | undefined;

	/** The call page on this machine: each call it starts runs on a bridge to its own server, in the
	 *  Home Chat when this session is still empty. */
	async function page(ctx: ExtensionCommandContext): Promise<void> {
		if (!credentials(ctx)) return;
		await home.resumeChat(ctx);
		pageHost ??= servePage(async url => {
			if (controller.active) throw new Error("A uRun Live call is already running here; end it first.");
			const creds = resolveCredentials(agentDir);
			if (!creds) throw new Error(`No uRun API key. Run /${COMMAND} key (or set URUN_API_KEY).`);
			await controller.start(ctx, creds, { audio: false, bridge: { url } });
		});
		// The desktop app reads the link from this file; when it started this omp, it shows the page itself.
		writePageLink(pageLinkFile(agentDir), pageHost.url);
		if (!process.env.URUN_LIVE_PAGE_FILE) openInBrowser(pageHost.url);
		ctx.ui.notify(`uRun Live call page: ${pageHost.url}`, "info");
	}

	async function setKey(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const file = keyFilePath(agentDir);
		if (args === "--clear" || args === "clear") {
			ctx.ui.notify(clearKeyFile(file) ? "uRun API key removed." : "No stored uRun API key.", "info");
			return;
		}
		const typed = args || (await ctx.ui.input("uRun API key", "urun_sk_…", { secret: true }));
		const key = typed?.trim();
		if (!key) {
			ctx.ui.notify("No key entered; nothing saved.", "info");
			return;
		}
		if (/\s/.test(key)) {
			ctx.ui.notify("That does not look like an API key (it contains whitespace); nothing saved.", "error");
			return;
		}
		const existing = readKeyFile(file);
		writeKeyFile(file, { ...existing, apiKey: key });
		ctx.ui.notify(`uRun API key saved to ${file} (owner-only).`, "info");
		await check(ctx);
	}

	/** Verifies the stored key against the live endpoint without ever echoing it. */
	async function check(ctx: ExtensionContext): Promise<void> {
		const creds = resolveCredentials(agentDir);
		if (!creds) return;
		try {
			const response = await fetch(`${creds.baseUrl}/v1/models`, {
				headers: { Authorization: `Bearer ${creds.apiKey}` },
				signal: AbortSignal.timeout(8_000),
			});
			if (response.status === 401 || response.status === 403) {
				ctx.ui.notify(`uRun rejected this API key (HTTP ${response.status}) at ${creds.baseUrl}.`, "error");
			}
		} catch (error) {
			ctx.ui.notify(`Could not reach ${creds.baseUrl}: ${error instanceof Error ? error.message : String(error)}`, "warning");
		}
	}

	function status(ctx: ExtensionContext): void {
		const creds = resolveCredentials(agentDir);
		const lines = [
			`key: ${creds ? `set (${creds.source === "env" ? "URUN_API_KEY" : keyFilePath(agentDir)})` : "not set"}`,
			`endpoint: ${creds ? liveWebSocketUrl(creds.baseUrl) : liveWebSocketUrl(DEFAULT_BASE_URL)}`,
			`session: ${controller.active ? `live (${controller.sessionId}), open delegations ${controller.openDelegations.length}, assistant audio ${controller.audioBytesReceived} bytes` : "stopped"}`,
			`video: ${videoLine()}`,
			`screen: ${screenLine()}`,
			`fast: ${controller.fast ? "on" : "off"}`,
			`avatar: ${controller.avatarLook}`,
			...controller.transcript.slice(-6).map(line => `  ${line}`),
		];
		ctx.ui.notify(lines.join("\n"), "info");
	}

	function screenLine(): string {
		const stats = controller.screenStats;
		if (!stats) return "none (bridge calls only)";
		const launch = stats.browserLaunchMs === undefined ? "" : `, browser launched in ${(stats.browserLaunchMs / 1000).toFixed(1)}s`;
		return `${stats.on ? "on" : "off"}, ${stats.captured} frames captured, ${stats.sent} sent at ${stats.fps.toFixed(1)} fps${launch}`;
	}

	function videoLine(): string {
		const stats = controller.videoStats;
		const seconds = (values: readonly number[]): string => values.map(ms => `${(ms / 1000).toFixed(1)}s`).join(" ");
		const latency = stats.latenciesMs.length ? `, first word to lips ${seconds(stats.latenciesMs)}` : "";
		const audioLatency = stats.audioLatenciesMs.length ? `, first audio to lips ${seconds(stats.audioLatenciesMs)}` : "";
		const stills = stats.cameraStills ? `, camera stills sent ${stats.cameraStills}` : "";
		const settings = `clip ${controller.clipFrames}`;
		if (!controller.videoOn) return `off (${settings})${stills}`;
		return `on (${settings}), ${stats.frames} frames at ${stats.fps.toFixed(1)} fps, ${stats.dropped} dropped${latency}${audioLatency}${stills}`;
	}

	function setVideo(args: string, ctx: ExtensionContext): void {
		const [sub, value] = args.split(/\s+/);
		const frames = CLIP_FRAMES.find(n => n === Number(value));
		if (sub === "clip" && frames !== undefined) {
			controller.setClipFrames(frames);
			ctx.ui.notify(`video: ${videoLine()}`, "info");
			return;
		}
		if (args !== "on" && args !== "off") {
			ctx.ui.notify(`video: ${videoLine()}`, "info");
			return;
		}
		controller.setVideo(args === "on");
		ctx.ui.notify(args === "on" ? `Avatar video starting; voice session ${controller.sessionId} continues.` : "Avatar video off.", "info");
	}

	function setAvatar(args: string, ctx: ExtensionContext): void {
		if (!args) {
			ctx.ui.notify(`avatar: ${controller.avatarLook}`, "info");
			return;
		}
		const look = args === "reset" ? DEFAULT_AVATAR_LOOK : args;
		controller.setAvatarLook(look);
		const file = keyFilePath(agentDir);
		writeKeyFile(file, { ...readKeyFile(file), avatarLook: args === "reset" ? undefined : look });
		ctx.ui.notify(`avatar: ${look}${controller.videoOn ? " (cuts to it at the next clip)" : ""}`, "info");
	}

	async function setEndpoint(args: string, ctx: ExtensionContext): Promise<void> {
		const file = keyFilePath(agentDir);
		const existing = readKeyFile(file);
		if (!args) {
			ctx.ui.notify(`endpoint: ${liveWebSocketUrl(existing.baseUrl ?? DEFAULT_BASE_URL)}`, "info");
			return;
		}
		const baseUrl = args === "reset" ? undefined : normalizeBaseUrl(args);
		writeKeyFile(file, { ...existing, baseUrl });
		ctx.ui.notify(`endpoint: ${liveWebSocketUrl(baseUrl ?? DEFAULT_BASE_URL)}`, "info");
	}

	pi.registerCommand(COMMAND, {
		description: "uRun voice: start|stop|key|status|say|play|mute|headphones|endpoint|join|leave|video|avatar",
		getArgumentCompletions: prefix =>
			SUBCOMMANDS.filter(name => name.startsWith(prefix.trim())).map(name => ({ value: name, label: name })),
		handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
			const [sub = "", ...restParts] = rawArgs.trim().split(/\s+/);
			const rest = rawArgs.trim().slice(sub.length).trim();
			controller.bind(ctx);
			// The call page's "Join a call" moves the call into that meeting.
			controller.onJoinRequest = link => void join(ctx, link);
			try {
				switch (sub) {
					case "":
						if (controller.active) controller.stop();
						else await start(ctx, true);
						return;
					case "start":
						await start(ctx, true);
						return;
					case "text":
						await start(ctx, false);
						return;
					case "bridge":
						await bridge(ctx, restParts);
						return;
					case "page":
						await page(ctx);
						return;
					case "join":
						await join(ctx, rest);
						return;
					case "leave":
						ctx.ui.notify(await leave("asked to leave"), "info");
						return;
					case "home":
						await home.command(rest, ctx);
						return;
					case "stop":
						controller.stop();
						ctx.ui.notify("uRun Live stopped.", "info");
						return;
					case "key":
						await setKey(rest, ctx);
						return;
					case "status":
						status(ctx);
						return;
					case "say":
						if (!rest) throw new Error("Usage: /urun-live say <text>");
						controller.say(rest);
						return;
					case "play":
						if (!restParts[0]) throw new Error("Usage: /urun-live play <audio file>");
						await controller.playFile(rest);
						return;
					case "mute":
					case "unmute":
						controller.setMuted(sub === "mute");
						return;
					case "headphones":
						controller.headphones = rest !== "off";
						ctx.ui.notify(`Headphones mode ${controller.headphones ? "on" : "off"}.`, "info");
						return;
					case "endpoint":
						await setEndpoint(rest, ctx);
						return;
					case "video":
						setVideo(rest, ctx);
						return;
					case "avatar":
						setAvatar(rest, ctx);
						return;
					case "fast":
						if (rest !== "on" && rest !== "off") {
							ctx.ui.notify(`fast: ${controller.fast ? "on" : "off"}`, "info");
							return;
						}
						controller.setFast(rest === "on");
						ctx.ui.notify(`⚡ Fast mode ${rest}.`, "info");
						return;
					default:
						ctx.ui.notify(USAGE, "info");
				}
			} catch (error) {
				ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
			}
		},
	});

	pi.registerShortcut(SHORTCUT, {
		description: "Toggle uRun Live voice",
		handler: async ctx => {
			if (controller.active) controller.stop();
			else await start(ctx, true);
		},
	});

	pi.on("session_start", (_event, ctx) => {
		controller.bind(ctx);
		const holder = pi.getShortcutConflict(SHORTCUT);
		if (holder) ctx.ui.notify(`${SHORTCUT} is already used (${holder.kind}); use /${COMMAND} instead.`, "warning");
	});
	// The process is ending: omp waits (2 s) for the call's Dexter session to be terminated.
	pi.on("session_shutdown", async () => {
		const released = controller.stop();
		// A meeting's sandbox is killed here; one left behind dies when its keepalive stops.
		const left = room?.leave("omp is shutting down");
		pageHost?.stop();
		if (pageHost) clearPageLink(pageLinkFile(agentDir));
		pageHost = undefined;
		await Promise.all([released, left]);
	});
	// Progress text (assistant turns that end in tool calls) is quiet context for the voice model.
	pi.on("message_end", (event, ctx) => {
		controller.bind(ctx);
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "toolUse") return;
		controller.onAssistantProgress(messageText(message.content));
	});
	// The final answer is spoken back and closes the delegation.
	pi.on("agent_end", (event, ctx) => {
		controller.bind(ctx);
		controller.onAgentFinished(lastAssistantText(event.messages));
	});
	// The coding agent's own switch for the call's shared screen; the caller's toggles call the same.
	if ("typebox" in pi) {
		const { Type } = pi.typebox;
		pi.registerTool({
			name: "set_screen_share",
			label: "Screen share",
			description:
				'On a uRun Live video call, turn the screen the caller watches on or off. target "browser": the call\'s own Chromium (returns the app URL for the browser tool). target "computer": a desktop the caller watches, driven by the computer helpers in eval. Turn on before using either; turn off when done or asked to stop sharing.',
			parameters: Type.Object({
				target: Type.Union([Type.Literal("browser"), Type.Literal("computer")]),
				on: Type.Boolean(),
			}),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
				try {
					const now = await controller.setShare(params.target, params.on);
					const browser = now.browser ? `browser on: use the browser tool's open with app: "${now.cdpUrl}"` : "browser off";
					return text(`${browser}; computer ${now.computer ? "on: the computer helpers in eval drive the shared desktop; computer.apps.list() lists its apps and computer.apps.open(name) starts one (the helpers load a moment after this call; if `computer` is not defined yet, wait a second and retry)" : "off"}.`);
				} catch (error) {
					return text(`Screen share unavailable: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		});
		// The avatar is the call's video: in a meeting the call joined it is the bot's camera tile.
		pi.registerTool({
			name: "meeting_camera",
			label: "Avatar camera",
			description:
				"On a uRun Live call, turn the bot's avatar video on or off. In a meeting the call joined (/urun-live join), the avatar is the bot's camera, and off shows its name card. Use it when someone asks to see you or your avatar, or to turn your camera on or off. The shared screen is presented in the meeting by set_screen_share.",
			parameters: Type.Object({ on: Type.Boolean() }),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				controller.setVideo(params.on);
				return { content: [{ type: "text" as const, text: `avatar video: ${videoLine()}` }], details: undefined };
			},
		});
		// Someone in the meeting says "leave": the agent hangs up the meeting it joined.
		pi.registerTool({
			name: "leave_call",
			label: "Leave meeting",
			description:
				"Leave the meeting this agent joined with /urun-live join (Google Meet, Teams, Zoom or Jitsi): the bot hangs up as a guest, the voice call ends and its browser sandbox is closed. Use it when someone in the meeting asks you to leave.",
			parameters: Type.Object({}),
			loadMode: "essential",
			approval: "read",
			async execute() {
				return { content: [{ type: "text" as const, text: await leave("asked to leave in the meeting") }], details: undefined };
			},
		});
		// A meeting the call joined (`/urun-live join`): the agent posts in the meeting's own chat.
		pi.registerTool({
			name: "meeting_chat",
			label: "Meeting chat",
			description:
				"On a uRun Live call that joined a meeting (Google Meet, Teams, Zoom or Jitsi), post `text` in the meeting's own chat, which everyone in the meeting sees. Use it for links, code, exact strings and anything that reads badly aloud, and to answer a request that came from the meeting chat or asks for the answer in chat; then say only that it is in the chat.",
			parameters: Type.Object({ text: Type.String({ description: "The message, exactly as the meeting should read it." }) }),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
				try {
					await controller.postMeetingChat(params.text);
					return text("Posted in the meeting chat.");
				} catch (error) {
					return text(`Not posted: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		});
		// Create mode: the agent directs shots on the call's video, cuts them into a program and exports ads.
		const reply = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
		const createOn = () => {
			const create = controller.create;
			if (!create) throw new Error("Create mode is off; turn it on with create_mode first.");
			return create;
		};
		const failed = (what: string, error: unknown) => reply(`${what}: ${error instanceof Error ? error.message : String(error)}`);
		pi.registerTool({
			name: "create_mode",
			label: "Create mode",
			description:
				"On a uRun Live call, turn Create mode on or off. On: the call's video stops showing the avatar and renders the shots you queue with create_shot; each is recorded as a clip in a workspace (a folder under ./create/ named after `title`; the same title reopens it) that the caller sees as a strip under the stage. Off: the avatar comes back. Returns the workspace.",
			parameters: Type.Object({
				on: Type.Boolean(),
				title: Type.Optional(Type.String({ description: 'The project, e.g. "Coastal Drive summer ad"; names the workspace folder.' })),
			}),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				try {
					const create = controller.setCreate(params.on, params.title);
					return reply(create ? `Create mode on.\n${create.describe()}` : "Create mode off; the avatar is back.");
				} catch (error) {
					return failed("Create mode unavailable", error);
				}
			},
		});
		pi.registerTool({
			name: "create_shot",
			label: "Create shot",
			description:
				"In Create mode, queue one shot: a 5-second LTX video clip rendered live on the call's stage, then recorded into the workspace and appended to the program. Shots render in order, about one every 5 s. Describe one continuous shot, concretely and visually, in present tense. For speech, put the exact words in `say` (12 words at most for 5 s); the video speaks them in its own voice. Without `say` the shot is silent of dialogue.",
			parameters: Type.Object({
				label: Type.String({ description: 'A short name for the strip: "Hook: the empty road".' }),
				subject: Type.String({ description: "Who or what is on screen, with look and wardrobe." }),
				scene: Type.String({ description: "Where: setting, light, time of day." }),
				camera: Type.String({ description: 'Framing and move: "low wide tracking shot".' }),
				action: Type.String({ description: "What happens in these 5 seconds." }),
				style: Type.Optional(Type.String({ description: 'Look of the film: "warm 35mm, golden hour".' })),
				sound: Type.Optional(Type.String({ description: "Ambient sound, without speech." })),
				say: Type.Optional(Type.String({ description: "The exact line spoken on screen." })),
			}),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				try {
					const create = createOn();
					const { prompt } = composeLtxPrompt(
						{ style: params.style ?? "", subject: params.subject, scene: params.scene, camera: params.camera, action: params.action, sound: params.sound ?? "", say: params.say ?? "" },
						"character",
					);
					const id = create.shot(prompt, params.label);
					return reply(`Queued ${id}; it records once it has streamed (about 9 s after it starts).\n${create.describe()}`);
				} catch (error) {
					return failed("Shot not queued", error);
				}
			},
		});
		pi.registerTool({
			name: "create_edit",
			label: "Create edit",
			description:
				"In Create mode, edit the program: move a clip to a 0-based position (`to`), trim it to `in`-`out` seconds of its own length, or delete it. The caller sees the change at once.",
			parameters: Type.Object({
				kind: Type.Union([Type.Literal("move"), Type.Literal("trim"), Type.Literal("delete")]),
				clip: Type.String({ description: 'The clip id, e.g. "clip3".' }),
				to: Type.Optional(Type.Integer({ minimum: 0 })),
				in: Type.Optional(Type.Number({ minimum: 0 })),
				out: Type.Optional(Type.Number({ minimum: 0 })),
			}),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				try {
					const create = createOn();
					const op = parseEditOp(params);
					if (!op) return reply("Not an edit: move needs `to`, trim needs `in` and `out`.");
					const result = create.edit(op);
					return reply(result.ok ? create.describe() : `Refused: ${result.reason}`);
				} catch (error) {
					return failed("Edit failed", error);
				}
			},
		});
		pi.registerTool({
			name: "create_overlay",
			label: "Create overlay",
			description:
				'In Create mode, add or replace a graphic over the program from `start` for `seconds` (program time). Give `text` for a headline or call to action in bold white type, or `html` for a whole HyperFrames scene file: a <template> whose root has data-composition-id equal to `id` and whose script registers window.__timelines["<id>"] (a paused gsap timeline). Overlays show in exports. `remove: true` deletes overlay `id`.',
			parameters: Type.Object({
				id: Type.Optional(Type.String({ description: "Lowercase letters, digits and dashes; give an existing id to replace it." })),
				label: Type.Optional(Type.String()),
				start: Type.Optional(Type.Number({ minimum: 0 })),
				seconds: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
				text: Type.Optional(Type.String()),
				place: Type.Optional(Type.Union([Type.Literal("top"), Type.Literal("center"), Type.Literal("bottom")])),
				html: Type.Optional(Type.String()),
				remove: Type.Optional(Type.Boolean()),
			}),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				try {
					const create = createOn();
					if (params.remove) {
						if (!params.id) return reply("Which overlay? Give its `id`.");
						return reply(create.removeOverlay(params.id) ? create.describe() : `No overlay ${params.id}.`);
					}
					if (params.start === undefined || params.seconds === undefined) return reply("An overlay needs `start` and `seconds`.");
					const id = create.setOverlay({
						id: params.id,
						label: params.label ?? params.text?.slice(0, 40) ?? "Overlay",
						start: params.start,
						seconds: params.seconds,
						text: params.text,
						place: params.place,
						html: params.html,
					});
					return reply(`Overlay ${id} set.\n${create.describe()}`);
				} catch (error) {
					return failed("Overlay not set", error);
				}
			},
		});
		pi.registerTool({
			name: "create_export",
			label: "Create export",
			description:
				'In Create mode, render the program with its overlays to an mp4: "9:16" (1080x1920, Reels/TikTok/Shorts), "1:1" (1080x1080, feed) or "16:9" (1920x1080). The video is cropped to fill the frame, so keep subjects centered for 9:16. Takes about 5 s per second of video; returns when done, and the caller can download it from the strip.',
			parameters: Type.Object({ aspect: Type.Union([Type.Literal("9:16"), Type.Literal("1:1"), Type.Literal("16:9")]) }),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				try {
					const create = createOn();
					const job = await create.export(params.aspect);
					const file = create.workspace.exportFile(job.id);
					return reply(job.state === "ready" ? `Exported ${job.id}: ${file} (${job.seconds?.toFixed(1)} s, ${((job.bytes ?? 0) / 1e6).toFixed(1)} MB).` : `Export ${job.id} failed: ${job.error}`);
				} catch (error) {
					return failed("Export failed", error);
				}
			},
		});
	}
	// Using the browser or the computer keeps the share from idling off, and puts that one on the stage.
	pi.on("tool_execution_start", event => {
		const code = (event.args as { code?: unknown } | undefined)?.code;
		if (event.toolName === "browser") controller.onShareUse("browser");
		else if (event.toolName === "eval" && typeof code === "string" && /\bcomputer\s*\./.test(code)) controller.onShareUse("computer");
	});
	// While the caller drives the shared screen, the agent's browser and computer wait for it back.
	pi.on("tool_call", event => {
		const reason = controller.blockedByHuman(event.toolName, event.input as Record<string, unknown>);
		return reason ? { block: true, reason } : undefined;
	});
}
