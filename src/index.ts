/**
 * urun-live: talk to your omp / Pi coding agent by voice through uRun's GPT-Live surface.
 *
 *   /urun-live key      paste your uRun API key (stored 0600 in the agent dir)
 *   /urun-live start    start a voice session (also ctrl+alt+u); /urun-live stop ends it
 *
 * Derived from the built-in `/live` module of oh-my-pi (MIT); it registers its own command and
 * shortcut and never touches the built-in `/live` or ctrl+l.
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	clearKeyFile,
	DEFAULT_BASE_URL,
	keyFilePath,
	liveWebSocketUrl,
	normalizeBaseUrl,
	ORCA_KEY_FILE,
	readKeyFile,
	resolveCredentials,
	type UrunCredentials,
	writeKeyFile,
} from "./config";
import { CLIP_FRAMES, DEFAULT_AVATAR_LOOK } from "./avatar";
import { LiveController, lastAssistantText, messageText } from "./controller";

const COMMAND = "urun-live";
const SHORTCUT = "ctrl+alt+u";
const SUBCOMMANDS = ["start", "stop", "key", "status", "say", "play", "mute", "unmute", "headphones", "endpoint", "text", "bridge", "video", "avatar"];

const USAGE = `Usage: /${COMMAND} <start|stop|key|status|say <text>|play <file>|mute|unmute|headphones [on|off]|endpoint [url|reset]|text|video [on|off|clip 65|121]|avatar [prompt|reset]>
  key              paste your uRun API key (masked prompt; also: URUN_API_KEY env var)
  start            start a voice session with microphone and speaker
  text             start a session without audio devices (drive with say/play)
  bridge <ws-url> [by]  voice call whose audio comes from and goes to that socket (Orca's admin.urun.sh calls)
  say <text>       type what you would say
  play <file>      stream an audio file as if spoken (needs ffmpeg)
  video on|off     the bot's LTX avatar video beside the voice call (same voice session); down the bridge, speaking in its own voice
  video clip 65|121  frames per avatar clip: 65 (default) starts speaking sooner, 121 runs longer shots
  avatar [prompt|reset]  show or set the avatar's look and scene (kept in the key file)`;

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
	try {
		const look = readKeyFile(keyFilePath(agentDir)).avatarLook;
		if (look) controller.setAvatarLook(look);
	} catch {
		// An unreadable key file is reported by the commands that need it.
	}

	function credentials(ctx: ExtensionContext): UrunCredentials | undefined {
		const found = resolveCredentials(agentDir);
		if (!found) ctx.ui.notify(`No uRun API key. Run /${COMMAND} key (or set URUN_API_KEY).`, "warning");
		return found;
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

	/** Orca's admin.urun.sh voice call: the page's audio arrives over the loopback socket at `args[0]`. */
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
			`key: ${creds ? `set (${creds.source === "orca" ? ORCA_KEY_FILE : creds.source === "env" ? "URUN_API_KEY" : keyFilePath(agentDir)})` : "not set"}`,
			`endpoint: ${creds ? liveWebSocketUrl(creds.baseUrl) : liveWebSocketUrl(DEFAULT_BASE_URL)}`,
			`session: ${controller.active ? `live (${controller.sessionId}), open delegations ${controller.openDelegations.length}, assistant audio ${controller.audioBytesReceived} bytes` : "stopped"}`,
			`video: ${videoLine()}`,
			`screen: ${screenLine()}`,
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
		description: "uRun voice: start|stop|key|status|say|play|mute|headphones|endpoint|video|avatar",
		getArgumentCompletions: prefix =>
			SUBCOMMANDS.filter(name => name.startsWith(prefix.trim())).map(name => ({ value: name, label: name })),
		handler: async (rawArgs: string, ctx: ExtensionCommandContext) => {
			const [sub = "", ...restParts] = rawArgs.trim().split(/\s+/);
			const rest = rawArgs.trim().slice(sub.length).trim();
			controller.bind(ctx);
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
	pi.on("session_shutdown", () => {
		controller.stop();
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
	}
	// Using the browser or the computer keeps the share from idling off, and puts that one on the stage.
	pi.on("tool_execution_start", event => {
		const code = (event.args as { code?: unknown } | undefined)?.code;
		if (event.toolName === "browser") controller.onShareUse("browser");
		else if (event.toolName === "eval" && typeof code === "string" && /\bcomputer\s*\./.test(code)) controller.onShareUse("computer");
	});
	// While the caller drives the shared screen, the agent's browser and computer wait for it back.
	pi.on("tool_call", event => {
		const reason = controller.blockedByHuman(event.toolName, event.input);
		return reason ? { block: true, reason } : undefined;
	});
}
