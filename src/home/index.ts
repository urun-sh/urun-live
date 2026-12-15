/**
 * The agent's persistent home (home.ts) wired into omp and Pi.
 *
 * - `before_agent_start`: the session's preamble (SOUL.md, MEMORY.md, memory rules), read when the
 *   session starts and kept unchanged for it. omp gets it appended to the system prompt on every
 *   turn, so the prompt cache holds; Pi, whose hook has no `systemPrompt[]`, gets it as the first
 *   message. Later turns get only what changed outside the chat, as a hidden message.
 * - `agent_end`: puts back the facts a write lost and marks new ones (record.ts), and makes this
 *   session the Home Chat a call resumes.
 * - `memory_forget` tool and `/urun-live home [new|forget <fact>|remember <fact>]`.
 * - Skills in `<home>/skills`: linked into omp's user skills folder, since omp 19.1.1 never emits
 *   `resources_discover`; returned as `skillPaths` from that hook on Pi.
 * Subagents get none of it: memory belongs to the main session.
 */
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { agentDir as resolveAgentDir } from "../config";
import { type ChatPointer, chatPointer, homeDir, linkSkills, readText, seedHome } from "./home";
import { type BotMemoryChange, countBotMemoryLines } from "./memory-lines";
import { buildPreamble, deltaText, type ForgetHow, type Known, memoryKnown, readMemoryTopics } from "./preamble";
import { MemoryRecord } from "./record";

export interface Home {
	readonly dir: string;
	/** `<home>/skills`: one folder per skill, SKILL.md in each. */
	readonly skillsDir: string;
	readonly chat: ChatPointer;
	/** The preamble a session starts with, and what the session then knows. */
	preamble(forget: ForgetHow): Promise<{ text: string; known: Known }>;
	/** What changed since `known`, null when nothing did, and what the session knows once told. */
	delta(known: Known): Promise<{ text: string | null; known: Known }>;
	/** A dated fact on top of MEMORY.md, as the user adds one. */
	addFact(text: string): Promise<BotMemoryChange>;
	/** The only way a fact leaves MEMORY.md for good; false when it was not there. */
	forget(fact: string): Promise<boolean>;
	/** A turn end: puts back lost facts and marks new ones with `label` (null: the user's own). */
	turnEnded(label: string | null): Promise<{ putBack: string[] }>;
}

const homes = new Map<string, Promise<Home>>();

/** The home in `dir` (default `$URUN_LIVE_HOME`, else `<agent dir>/urun-live/home`), seeded; one per
 *  folder in this process, so every session here shares its record. */
export function openHome(options: { dir?: string; hostAgentDir?: string } = {}): Promise<Home> {
	const dir = path.resolve(options.dir ?? homeDir(options.hostAgentDir));
	let home = homes.get(dir);
	if (!home) {
		home = createHome(dir);
		homes.set(dir, home);
		home.catch(() => homes.delete(dir));
	}
	return home;
}

async function createHome(dir: string): Promise<Home> {
	await seedHome(dir);
	const record = new MemoryRecord(dir);
	const read = async () => {
		const [soul, memory, topics] = await Promise.all([readText(path.join(dir, "SOUL.md")), readText(path.join(dir, "MEMORY.md")), readMemoryTopics(dir)]);
		return { soul, memory, topics };
	};
	return {
		dir,
		skillsDir: path.join(dir, "skills"),
		chat: chatPointer(dir),
		async preamble(forget) {
			const readAt = Date.now();
			const now = await read();
			record.started(now.memory, readAt);
			return {
				text: buildPreamble({ home: dir, soul: now.soul, memory: now.memory, forget }),
				known: { soul: now.soul, memory: memoryKnown(null, now.memory), topics: now.topics },
			};
		},
		async delta(known) {
			const now = await read();
			return { text: deltaText(known, now), known: { soul: now.soul, memory: memoryKnown(known.memory, now.memory), topics: now.topics } };
		},
		addFact: text => record.addFact(text),
		forget: fact => record.forget(fact),
		turnEnded: label => record.turnEnded(label),
	};
}

const MESSAGE_TYPE = "urun-live-home";
const OTHER_MEMORY = /^\s*memory(?:\.backend:|:\s*\n(?:[ \t]+.*\n)*?[ \t]+backend:)\s*["']?(local|hindsight|mnemopi|sharpshooter)\b/m;

/** omp's own memory backend from `<agent dir>/config.yml`, when it is on. */
function ompMemoryBackend(agentDir: string): string | undefined {
	try {
		return OTHER_MEMORY.exec(fs.readFileSync(path.join(agentDir, "config.yml"), "utf8"))?.[1];
	} catch {
		return undefined;
	}
}

/** omp names each session's agent; Pi has no subagents and no `agent`. */
function isSubagent(ctx: ExtensionContext): boolean {
	return ctx.agent?.kind === "sub";
}

export interface HomeWiring {
	/** `/urun-live home …`. */
	command(args: string, ctx: ExtensionCommandContext): Promise<void>;
	/** Before a call page opens: an empty session resumes the Home Chat. */
	resumeChat(ctx: ExtensionCommandContext): Promise<void>;
}

/**
 * Wires the home into the host. `hostAgentDir` is omp's agent dir (undefined on Pi); `callLabel`
 * names where a turn came from when it was not the user typing (a uRun Live call), for the mark on
 * the facts it adds.
 */
export function wireHome(pi: ExtensionAPI, options: { hostAgentDir?: string; callLabel: () => string | null }): HomeWiring {
	const omp = options.hostAgentDir !== undefined;
	const forgetHow: ForgetHow = "typebox" in pi ? "tool" : "command";
	const home = () => openHome({ hostAgentDir: options.hostAgentDir });
	/** The session the preamble was read for, the preamble, and what that session knows now. */
	let session: { id: string; text: string; known: Known; told: boolean } | undefined;
	let warned = false;

	const link = async (ctx?: ExtensionContext) => {
		if (!omp) return;
		const { skillsDir } = await home();
		const { clashes } = await linkSkills(skillsDir, path.join(resolveAgentDir(options.hostAgentDir), "skills"));
		if (clashes.length) ctx?.ui.notify(`urun-live home: skills not linked, a skill of that name already exists: ${clashes.join(", ")}`, "warning");
	};
	// Before omp loads its skills when it can: the links are what lists them.
	link().catch(() => {});

	pi.on("session_start", async (_event, ctx) => {
		if (isSubagent(ctx)) return;
		await link(ctx).catch(error => ctx.ui.notify(`urun-live home: ${error instanceof Error ? error.message : String(error)}`, "warning"));
		const backend = omp && !warned ? ompMemoryBackend(resolveAgentDir(options.hostAgentDir)) : undefined;
		if (backend) {
			warned = true;
			ctx.ui.notify(`omp's memory backend (${backend}) is on beside urun-live's home; where they disagree, the home (${(await home()).dir}) wins.`, "warning");
		}
	});

	pi.on("resources_discover", async () => (omp ? undefined : { skillPaths: [(await home()).skillsDir] }));

	pi.on("before_agent_start", async (event, ctx) => {
		if (isSubagent(ctx) || event.reason === "revive") return undefined;
		const h = await home();
		const id = ctx.sessionManager.getSessionId();
		let delta: string | null = null;
		if (session?.id !== id) {
			const { text, known } = await h.preamble(forgetHow);
			session = { id, text, known, told: false };
		} else {
			const next = await h.delta(session.known);
			session.known = next.known;
			delta = next.text;
		}
		const message = (text: string) => ({ customType: MESSAGE_TYPE, content: text, display: false });
		if (Array.isArray(event.systemPrompt)) {
			return { systemPrompt: [...event.systemPrompt, session.text], ...(delta ? { message: message(delta) } : {}) };
		}
		// Pi: the preamble as the session's first message here.
		const first = session.told ? null : session.text;
		session.told = true;
		const text = [first, delta].filter(part => part !== null).join("\n\n");
		return text ? { message: message(text) } : undefined;
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (isSubagent(ctx)) return;
		const h = await home();
		const { putBack } = await h.turnEnded(options.callLabel());
		if (putBack.length) {
			pi.sendMessage(
				{
					customType: MESSAGE_TYPE,
					content: `[urun-live: these MEMORY.md lines were put back, since a line leaves only through ${forgetHow === "tool" ? "the memory_forget tool" : "/urun-live home forget"}.]\n${putBack.join("\n")}`,
					display: false,
				},
				{ deliverAs: "nextTurn" },
			);
		}
		const sessionFile = ctx.sessionManager.getSessionFile();
		if (sessionFile) await h.chat.set(sessionFile);
		// What the agent wrote this turn, it knows; the next turn hears only of later changes.
		if (session?.id === ctx.sessionManager.getSessionId()) session.known = (await h.delta(session.known)).known;
	});

	if ("typebox" in pi) {
		const { Type } = pi.typebox;
		pi.registerTool({
			name: "memory_forget",
			label: "Forget",
			description:
				"Remove a line from your MEMORY.md for good: the only way a line leaves it (a line taken out any other way is put back at the end of the turn). Give the fact's words or its whole line; to replace a fact, forget it, then add the new line.",
			parameters: Type.Object({ fact: Type.String({ description: "The fact's words, or its whole line." }) }),
			loadMode: "essential",
			approval: "read",
			async execute(_id, params) {
				const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: undefined });
				try {
					return text((await (await home()).forget(params.fact)) ? "Forgotten." : "No such line in MEMORY.md.");
				} catch (error) {
					return text(`Not forgotten: ${error instanceof Error ? error.message : String(error)}`);
				}
			},
		});
	}

	return {
		async command(args, ctx) {
			const h = await home();
			const [sub = "", ...rest] = args.trim().split(/\s+/);
			const fact = rest.join(" ").replace(/^"(.*)"$/, "$1");
			if (sub === "new") {
				const { cancelled } = await ctx.newSession();
				if (cancelled) return;
				await h.chat.reset();
				ctx.ui.notify("Started fresh: this session becomes the Home Chat after its first turn.", "info");
			} else if (sub === "forget" && fact) {
				ctx.ui.notify((await h.forget(fact)) ? `Forgot: ${fact}` : `No such line in MEMORY.md: ${fact}`, "info");
			} else if (sub === "remember" && fact) {
				await h.addFact(fact);
				ctx.ui.notify(`Remembered: ${fact}`, "info");
			} else {
				const memory = readText(path.join(h.dir, "MEMORY.md")) ?? "";
				ctx.ui.notify(
					[`home: ${h.dir}`, `MEMORY.md: ${countBotMemoryLines(memory)} lines`, `Home Chat: ${(await h.chat.get()) ?? "none yet"}`, "usage: /urun-live home [new|forget <fact>|remember <fact>]"].join("\n"),
					"info",
				);
			}
		},
		async resumeChat(ctx) {
			if (ctx.sessionManager.getEntries().some(entry => entry.type === "message")) return;
			const file = await (await home()).chat.get();
			if (!file || file === ctx.sessionManager.getSessionFile()) return;
			const { cancelled } = await ctx.switchSession(file);
			if (!cancelled) ctx.ui.notify(`Resumed the Home Chat (${file}); /urun-live home new starts fresh.`, "info");
		},
	};
}
